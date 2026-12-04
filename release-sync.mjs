#!/usr/bin/env node
/*
 * Copyright 2026 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

// Code Sync of the release branches, and a check of what aem.live serves for them.
//
//   node release-sync.mjs check              semantic-release verifyConditions: the API key
//   node release-sync.mjs release <version>  semantic-release publish, after tagger.sh --push
//   node release-sync.mjs sync <branch>...   sync only (delivery canary)
//
// AEM Code Sync starts a new branch from the content of an existing one and then applies only
// the pushed commit's changes, so a new exact branch can serve another release's files
// (release-2-53-1 served 2.53.0's form plugin). The collector refuses a version whose served
// manifest or files don't match. So every release runs a full sync of each branch it wrote,
// waits for the sync jobs, and fails unless aem.live serves the published manifest and files.
//
// AEM_ADMIN_API_KEY is the site's admin API key (role develop), in the release environment.
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { DEFAULT_MANIFEST, readManifest } from './release-manifest.mjs';

export const ADMIN = 'https://admin.hlx.page';
// The aem.live hosts the collector reads: rum.hlx.page reads aem.live,
// rum.hlx-cloudflare.page reads aem-cloudflare.live, and the collector's Fastly CI
// deployment reads aem-fastly.live.
export const HOSTS = ['aem.live', 'aem-fastly.live', 'aem-cloudflare.live'];
// Code Sync doesn't purge aem-cloudflare.live (seen 2 Dec 2026: release-2-x kept serving a
// 5-day-old manifest after a full sync and a cache purge). New exact branches aren't cached
// there yet, so they are checked on all hosts; moved aliases only where the purge works.
export const ALIAS_HOSTS = ['aem.live', 'aem-fastly.live'];
const RETRY_STATUS = new Set([0, 409, 429, 500, 502, 503, 504]);
const BRANCH = /^[0-9A-Za-z][0-9A-Za-z-]*$/;
// Same versions and branch names as tagger.sh.
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$/;
const DAY = 24 * 60 * 60 * 1000;

function fail(message) {
  throw new Error(`release-sync: ${message}`);
}

export function releaseBranches(version) {
  if (!VERSION.test(version)) {
    fail(`unsupported version: ${version}`);
  }
  const exact = `release-${version.replace(/[^0-9A-Za-z]/g, '-')}`;
  const stable = /^([0-9]+)\.([0-9]+)\.[0-9]+$/.exec(version);
  return stable
    ? [exact, `release-${stable[1]}-${stable[2]}-x`, `release-${stable[1]}-x`]
    : [exact];
}

// @adobe/helix-rum-js is the AEM site helix-rum-js of org adobe (the GitHub repository).
export function siteFor(name) {
  const match = /^@([a-z0-9-]+)\/([a-z0-9-]+)$/.exec(name || '');
  if (!match) {
    fail(`cannot derive the AEM site from package name ${name}`);
  }
  return { owner: match[1], site: match[2] };
}

export function gitRemoteHeads(branches) {
  const out = execFileSync('git', ['ls-remote', '--heads', 'origin', ...branches.map((b) => `refs/heads/${b}`)], { encoding: 'utf8' });
  return new Map(out.split('\n').filter(Boolean).map((line) => {
    const [sha, ref] = line.split('\t');
    return [ref.replace(/^refs\/heads\//, ''), sha];
  }));
}

function withDefaults(deps) {
  return {
    fetch: globalThis.fetch,
    sleep: (ms) => delay(ms),
    log: (message) => process.stderr.write(`${message}\n`),
    remoteHeads: gitRemoteHeads,
    now: () => Date.now(),
    pollMs: 2000,
    syncTimeoutMs: 5 * 60 * 1000,
    // How long to wait for the sync job of tagger.sh's push to show up.
    pushSyncGraceMs: 30 * 1000,
    verifyAttempts: 12,
    verifyDelayMs: 5000,
    requestTimeoutMs: 30 * 1000,
    ...deps,
  };
}

function requireKey(key) {
  if (!key) {
    fail('AEM_ADMIN_API_KEY is not set: the release environment needs the site\'s admin API key (role develop), see docs/CI-CREDENTIALS.md');
  }
}

// The key goes to the admin API only.
async function admin(d, key, method, url) {
  if (!url.startsWith(`${ADMIN}/`)) {
    fail(`refusing to send the API key to ${url}`);
  }
  let resp;
  try {
    resp = await d.fetch(url, {
      method,
      headers: { authorization: `token ${key}` },
      signal: AbortSignal.timeout(d.requestTimeoutMs),
    });
  } catch (e) {
    return { status: 0, error: e.message };
  }
  const text = await resp.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch (e) {
    body = undefined;
  }
  return { status: resp.status, error: resp.headers.get('x-error') || '', body };
}

export async function checkKey({ owner, site, key }, deps = {}) {
  const d = withDefaults(deps);
  requireKey(key);
  const resp = await admin(d, key, 'GET', `${ADMIN}/profile/${owner}/${site}/main`);
  if (resp.status !== 200) {
    fail(`AEM_ADMIN_API_KEY is not valid for ${owner}/${site}: ${resp.status} ${resp.error}`.trim());
  }
  const { roles = [], exp } = resp.body?.profile ?? {};
  // basic_author is documented with code:write, but Code Sync refuses it (403).
  if (!roles.includes('develop') && !roles.includes('admin')) {
    fail(`AEM_ADMIN_API_KEY for ${owner}/${site} has roles ${roles.join(', ') || '(none)'}; Code Sync needs develop`);
  }
  if (Number.isFinite(exp)) {
    const date = new Date(exp * 1000).toISOString().slice(0, 10);
    const days = Math.floor((exp * 1000 - d.now()) / DAY);
    d.log(days < 30
      ? `WARNING: AEM_ADMIN_API_KEY for ${owner}/${site} expires on ${date}, in ${days} days. Rotate it (docs/CI-CREDENTIALS.md).`
      : `AEM_ADMIN_API_KEY for ${owner}/${site} (${roles.join(', ')}) is valid until ${date}`);
  }
  return { roles, exp };
}

/* eslint-disable no-await-in-loop -- polling is sequential by design */
// Wait until no other Code Sync job for the branch is unfinished. The push itself starts
// one (that is the job that can seed a new branch with another branch's files), so with
// `push`, wait up to pushSyncGraceMs for it to appear: the full sync must write last.
async function settle(d, {
  owner, site, key, branch, since, exclude, push, deadline,
}) {
  const appearBy = d.now() + (push ? d.pushSyncGraceMs : 0);
  for (;;) {
    const list = await admin(d, key, 'GET', `${ADMIN}/job/${owner}/${site}/${branch}/code`);
    if (list.status !== 200 || !Array.isArray(list.body?.jobs)) {
      fail(`cannot list Code Sync jobs for ${branch}: ${list.status} ${list.error}`.trim());
    }
    const jobs = list.body.jobs.filter((job) => job.branch === branch && job.name !== exclude
      && Date.parse(job.time) >= since);
    const running = jobs.filter((job) => job.state !== 'stopped');
    if (!running.length && (jobs.length || d.now() >= appearBy)) {
      return;
    }
    if (d.now() >= deadline) {
      fail(`Code Sync job ${running[0]?.name ?? '(push)'} for ${branch} did not finish in time`);
    }
    await d.sleep(d.pollMs);
  }
}

export async function syncBranch({
  owner, site, key, branch, commit, since,
}, deps = {}) {
  const d = withDefaults(deps);
  requireKey(key);
  if (!BRANCH.test(branch)) {
    fail(`invalid branch name: ${branch}`);
  }
  const deadline = d.now() + d.syncTimeoutMs;
  const ctx = {
    owner, site, key, branch, deadline, since: since ?? d.now() - 2 * 60 * 1000,
  };
  await settle(d, { ...ctx, push: true });
  let started;
  for (;;) {
    const resp = await admin(d, key, 'POST', `${ADMIN}/code/${owner}/${site}/${branch}/*`);
    if (resp.status === 202 && typeof resp.body?.links?.self === 'string') {
      started = resp.body;
      break;
    }
    if (!RETRY_STATUS.has(resp.status) || d.now() >= deadline) {
      fail(`Code Sync of ${branch} did not start: ${resp.status} ${resp.error}`.trim());
    }
    await d.sleep(d.pollMs);
  }
  const job = started.links.self;
  if (!job.startsWith(`${ADMIN}/job/${owner}/${site}/${branch}/code/`)) {
    fail(`unexpected Code Sync job for ${branch}: ${job}`);
  }
  for (;;) {
    const resp = await admin(d, key, 'GET', job);
    if (resp.status === 200 && resp.body?.state === 'stopped') {
      break;
    }
    if (d.now() >= deadline) {
      fail(`Code Sync job ${job} did not finish within ${d.syncTimeoutMs / 1000}s (${resp.body?.state ?? resp.status})`);
    }
    await d.sleep(d.pollMs);
  }
  await settle(d, { ...ctx, exclude: started.job?.name });
  const details = await admin(d, key, 'GET', `${job}/details`);
  const { data = {}, progress = {}, error } = details.body ?? {};
  const problems = [];
  if (details.status !== 200) {
    problems.push(`job details: ${details.status} ${details.error}`.trim());
  }
  if (error) {
    problems.push(`error: ${typeof error === 'string' ? error : JSON.stringify(error)}`);
  }
  if (data.phase !== 'completed') {
    problems.push(`phase ${data.phase ?? '(none)'}`);
  }
  if (progress.failed) {
    problems.push(`${progress.failed} of ${progress.total} resources failed`);
  }
  if (data.sha !== commit) {
    problems.push(`synced ${data.sha ?? '(no commit)'}, expected ${commit}`);
  }
  if (problems.length) {
    fail(`Code Sync of ${branch} (${job}): ${problems.join('; ')}`);
  }
  d.log(`Synced ${branch} at ${commit.slice(0, 7)}: ${progress.processed ?? '?'} resources (${started.job?.name ?? job})`);
  return { job, progress };
}

export function servedUrl({
  owner, site, branch, host,
}, path) {
  return `https://${branch}--${site}--${owner}.${host}/${path}`;
}

async function fetchBytes(d, url) {
  try {
    const resp = await d.fetch(url, { signal: AbortSignal.timeout(d.requestTimeoutMs) });
    return { status: resp.status, bytes: Buffer.from(await resp.arrayBuffer()) };
  } catch (e) {
    return { status: 0, error: e.message };
  }
}

function describeManifest(bytes) {
  try {
    return `version ${JSON.parse(bytes.toString('utf8')).version}`;
  } catch (e) {
    return 'not a release manifest';
  }
}

// What one host serves for one branch: the manifest (byte for byte) and, for exact
// branches, every file it lists (SHA-384 and size of the decoded bytes).
export async function servedProblems(target, deps = {}) {
  const d = withDefaults(deps);
  const where = `${target.host} ${target.branch}`;
  const problems = [];
  const served = await fetchBytes(d, servedUrl(target, DEFAULT_MANIFEST));
  if (served.status !== 200) {
    problems.push(`${where}: ${DEFAULT_MANIFEST} ${served.status || served.error}`);
  } else if (!served.bytes.equals(target.manifestBytes)) {
    problems.push(`${where}: ${DEFAULT_MANIFEST} is ${describeManifest(served.bytes)}, not the published manifest`);
  }
  const files = Object.entries(target.files ?? {});
  const results = await Promise.all(files.map(async ([path, approved]) => {
    const file = await fetchBytes(d, servedUrl(target, path));
    if (file.status !== 200) {
      return `${where}: ${path} ${file.status || file.error}`;
    }
    const integrity = `sha384-${createHash('sha384').update(file.bytes).digest('base64')}`;
    return integrity === approved.integrity && file.bytes.length === approved.size
      ? undefined : `${where}: ${path} does not match the manifest`;
  }));
  return [...problems, ...results.filter(Boolean)];
}

// A purge takes a moment to reach every edge, so retry before failing.
async function verifyServed(targets, d) {
  for (let attempt = 1; ; attempt += 1) {
    const problems = (await Promise.all(targets.map((t) => servedProblems(t, d)))).flat();
    if (!problems.length) {
      return;
    }
    if (attempt >= d.verifyAttempts) {
      fail(`aem.live does not serve the release after ${attempt} checks:\n  ${problems.join('\n  ')}`);
    }
    d.log(`Waiting for aem.live (check ${attempt}): ${problems[0]}${problems.length > 1 ? ` and ${problems.length - 1} more` : ''}`);
    await d.sleep(d.verifyDelayMs);
  }
}
/* eslint-enable no-await-in-loop */

async function headsAt(d, branches) {
  const heads = await d.remoteHeads(branches);
  const missing = branches.filter((branch) => !heads.get(branch));
  if (missing.length) {
    fail(`not on origin: ${missing.join(', ')}`);
  }
  return heads;
}

export async function syncRelease({ version, cwd = process.cwd(), key }, deps = {}) {
  const d = withDefaults(deps);
  requireKey(key);
  const manifest = readManifest(cwd, DEFAULT_MANIFEST);
  const manifestBytes = readFileSync(join(cwd, DEFAULT_MANIFEST));
  if (manifest.version !== version) {
    fail(`${DEFAULT_MANIFEST} is for ${manifest.version}, not ${version}`);
  }
  const { owner, site } = siteFor(manifest.package);
  const [exact, ...aliases] = releaseBranches(version);
  // tagger.sh pushed all of them atomically to one artifact commit.
  const heads = await headsAt(d, [exact, ...aliases]);
  const commit = heads.get(exact);
  const moved = aliases.filter((branch) => heads.get(branch) !== commit);
  if (moved.length) {
    fail(`${moved.join(', ')} not at the release commit ${commit} of ${exact}`);
  }
  const base = {
    owner, site, key, commit, manifestBytes, since: d.now() - 2 * 60 * 1000,
  };

  await syncBranch({ ...base, branch: exact }, d);
  await verifyServed(HOSTS.map((host) => ({
    ...base, branch: exact, host, files: manifest.files,
  })), d);

  await Promise.all(aliases.map((branch) => syncBranch({ ...base, branch }, d)));
  await verifyServed(aliases.flatMap((branch) => ALIAS_HOSTS.map((host) => ({
    ...base, branch, host,
  }))), d);
  const cached = HOSTS.filter((host) => !ALIAS_HOSTS.includes(host));
  const stale = (await Promise.all(aliases.flatMap((branch) => cached.map((host) => servedProblems({
    ...base, branch, host,
  }, d))))).flat();
  stale.forEach((problem) => d.log(`WARNING: ${problem}. Code Sync doesn't purge this cache; the collector there keeps resolving the alias to the release it has cached until the cache expires.`));

  d.log(`Verified ${manifest.package}@${version}: ${exact} serves all ${Object.keys(manifest.files).length} files on ${HOSTS.join(', ')}${aliases.length ? `; ${aliases.join(', ')} serve its manifest on ${ALIAS_HOSTS.join(', ')}` : ''}`);
}

export async function syncBranches({ branches, cwd = process.cwd(), key }, deps = {}) {
  const d = withDefaults(deps);
  requireKey(key);
  const { owner, site } = siteFor(JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).name);
  const invalid = branches.filter((branch) => !BRANCH.test(branch));
  if (invalid.length) {
    fail(`invalid branch name: ${invalid.join(', ')}`);
  }
  const heads = await headsAt(d, branches);
  const since = d.now() - 2 * 60 * 1000;
  await Promise.all(branches.map((branch) => syncBranch({
    owner, site, key, branch, commit: heads.get(branch), since,
  }, d)));
}

async function main([command, ...args]) {
  const cwd = process.cwd();
  const key = process.env.AEM_ADMIN_API_KEY;
  if (command === 'check' && args.length === 0) {
    const { owner, site } = siteFor(JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).name);
    await checkKey({ owner, site, key });
  } else if (command === 'release' && args.length === 1) {
    await syncRelease({ version: args[0], cwd, key });
  } else if (command === 'sync' && args.length > 0) {
    await syncBranches({ branches: args, cwd, key });
  } else {
    fail('usage: check | release <version> | sync <branch>...');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  });
}
