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
//   node release-sync.mjs release <version>  semantic-release publish, after tagger.sh --exact
//   node release-sync.mjs promote <version>  the same for a published release (recovery)
//   node release-sync.mjs sync <branch>...   sync only (delivery canary)
//
// AEM Code Sync starts a new branch from the content of an existing one and then applies only
// the pushed commit's changes, so a new exact branch can serve another release's files
// (release-2-53-1 served 2.53.0's form plugin). The collector refuses a version whose served
// manifest or files don't match. So every release runs a full sync of the exact branch,
// waits for the sync jobs, and fails unless aem.live serves the published manifest and files.
// Only then does it move the aliases (tagger.sh --promote) and sync and check those: until
// then they keep pointing at the previous release, which aem.live serves, so the collector
// never resolves an alias to a version aem.live isn't serving yet.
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
// The files loaders request through each alias, from the collector's logs (the collector's
// coverage check replays the same list). An alias isn't moved to a release that lacks one.
export const ALIAS_REQUESTS_URL = 'https://raw.githubusercontent.com/adobe/helix-rum-collector/main/tools/alias-requests.json';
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

// The release manifest of a published exact branch, from git (the promote command, which runs
// without a build).
export function gitArtifactManifest(branch, commit, cwd) {
  execFileSync('git', ['fetch', '--quiet', '--no-tags', 'origin', `refs/heads/${branch}`], { cwd });
  const fetched = execFileSync('git', ['rev-parse', 'FETCH_HEAD'], { cwd, encoding: 'utf8' }).trim();
  if (fetched !== commit) {
    fail(`${branch} moved while reading it: ${fetched}, not ${commit}`);
  }
  return execFileSync('git', ['show', `${commit}:${DEFAULT_MANIFEST}`], { cwd });
}

const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

// The files listed for this package under the specs whose alias this release moves (^major,
// ~major.minor) that its manifest doesn't have, as spec/file. Fails closed: a list that isn't
// an object of packages, has no object for this package, or has a spec that isn't a list of
// file names stops the promotion instead of passing as empty. A spec that isn't listed has
// no requested files.
export function missingAliasFiles(requests, manifest, version) {
  const pkg = manifest.package.replace(/^@[^/]+\//, '');
  const [major, minor] = version.split('.');
  if (!isPlainObject(requests)) {
    fail('the alias request list is not an object of packages');
  }
  if (!Object.hasOwn(requests, pkg) || !isPlainObject(requests[pkg])) {
    fail(`the alias request list has no object of spec: files for ${pkg}`);
  }
  const listed = requests[pkg];
  return [`^${major}`, `~${major}.${minor}`].flatMap((spec) => {
    if (!Object.hasOwn(listed, spec)) {
      return [];
    }
    const files = listed[spec];
    if (!Array.isArray(files) || files.some((f) => typeof f !== 'string' || !f)) {
      fail(`alias requests for ${pkg} ${spec} are not a list of files`);
    }
    return files.filter((file) => !Object.hasOwn(manifest.files, file))
      .map((file) => `${spec}/${file}`);
  });
}

function parseManifest(bytes) {
  let manifest;
  try {
    manifest = JSON.parse(bytes.toString('utf8'));
  } catch (e) {
    fail(`${DEFAULT_MANIFEST} is not JSON`);
  }
  if (manifest?.schema !== 1 || typeof manifest.files !== 'object' || !manifest.files) {
    fail(`${DEFAULT_MANIFEST} is not a schema 1 release manifest`);
  }
  return manifest;
}

async function fetchBytes(d, url) {
  try {
    const resp = await d.fetch(url, { signal: AbortSignal.timeout(d.requestTimeoutMs) });
    return { status: resp.status, bytes: Buffer.from(await resp.arrayBuffer()) };
  } catch (e) {
    return { status: 0, error: e.message };
  }
}

// The collector's alias request list. Retries a passing failure for about a minute; any other
// status, or a list that isn't JSON, fails at once.
async function readAliasRequests(d) {
  const deadline = d.now() + d.aliasListWaitMs;
  let resp = await fetchBytes(d, ALIAS_REQUESTS_URL);
  while (RETRY_STATUS.has(resp.status) && d.now() + d.aliasListDelayMs < deadline) {
    d.log(`Waiting for ${ALIAS_REQUESTS_URL}: ${resp.status || resp.error}`);
    // eslint-disable-next-line no-await-in-loop -- retries are sequential by design
    await d.sleep(d.aliasListDelayMs);
    // eslint-disable-next-line no-await-in-loop -- retries are sequential by design
    resp = await fetchBytes(d, ALIAS_REQUESTS_URL);
  }
  if (resp.status !== 200) {
    fail(`cannot read ${ALIAS_REQUESTS_URL}: ${resp.status || resp.error}`);
  }
  try {
    return JSON.parse(resp.bytes.toString('utf8'));
  } catch (e) {
    return fail(`cannot read ${ALIAS_REQUESTS_URL}: not JSON (${e.message})`);
  }
}

function withDefaults(deps) {
  return {
    fetch: globalThis.fetch,
    sleep: (ms) => delay(ms),
    log: (message) => process.stderr.write(`${message}\n`),
    remoteHeads: gitRemoteHeads,
    // tagger.sh pushes as the publisher App (the checkout's credentials); its output goes to
    // stderr, since semantic-release reads a publish command's stdout.
    promote: (version, cwd) => execFileSync('/bin/bash', ['./tagger.sh', version, '--promote'], {
      cwd, stdio: ['ignore', 2, 2],
    }),
    artifactManifest: gitArtifactManifest,
    aliasRequests: readAliasRequests,
    now: () => Date.now(),
    pollMs: 2000,
    syncTimeoutMs: 5 * 60 * 1000,
    // How long to wait for the sync job of tagger.sh's push to show up before the first
    // full sync, and in total (from the start of the release) before giving up on it.
    pushSyncGraceMs: 30 * 1000,
    pushWaitMs: 3 * 60 * 1000,
    verifyAttempts: 12,
    verifyDelayMs: 5000,
    requestTimeoutMs: 30 * 1000,
    // Retries of the collector's alias request list: npm has the release by then.
    aliasListWaitMs: 60 * 1000,
    aliasListDelayMs: 10 * 1000,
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
function jobUrl({ owner, site, branch }, name) {
  return `${ADMIN}/job/${owner}/${site}/${branch}/code/${name}`;
}

// This branch's Code Sync jobs created since `since`. The list covers the whole site.
async function branchJobs(d, ctx) {
  const list = await admin(d, ctx.key, 'GET', `${ADMIN}/job/${ctx.owner}/${ctx.site}/${ctx.branch}/code`);
  if (list.status !== 200 || !Array.isArray(list.body?.jobs)) {
    fail(`cannot list Code Sync jobs for ${ctx.branch}: ${list.status} ${list.error}`.trim());
  }
  return list.body.jobs.filter((job) => job.branch === ctx.branch
    && Date.parse(job.time) >= ctx.since);
}

// The commit a job synced; cached once known (a just-created job may not have one yet).
async function syncedCommit(d, ctx, name) {
  if (!ctx.shas.has(name)) {
    const details = await admin(d, ctx.key, 'GET', `${jobUrl(ctx, name)}/details`);
    const sha = details.body?.data?.sha;
    if (details.status === 200 && typeof sha === 'string') {
      ctx.shas.set(name, sha);
    }
  }
  return ctx.shas.get(name);
}

// Wait until none of the branch's other jobs (not this script's own syncs) is unfinished.
// Returns them.
async function settle(d, ctx) {
  for (;;) {
    const jobs = (await branchJobs(d, ctx)).filter((job) => !ctx.own.has(job.name));
    const running = jobs.filter((job) => job.state !== 'stopped');
    if (!running.length) {
      return jobs;
    }
    if (d.now() >= ctx.deadline) {
      fail(`Code Sync job ${running[0].name} for ${ctx.branch} did not finish in time`);
    }
    await d.sleep(d.pollMs);
  }
}

// The push's own sync job is another job that synced the pushed commit. That is the job
// that can seed a new branch with another branch's files. A recent job of another commit
// (an earlier release or a manual sync) doesn't count.
async function pushSeen(d, ctx, jobs) {
  const shas = await Promise.all(jobs.map((job) => syncedCommit(d, ctx, job.name)));
  return shas.includes(ctx.commit);
}

async function startSync(d, ctx) {
  for (;;) {
    const resp = await admin(d, ctx.key, 'POST', `${ADMIN}/code/${ctx.owner}/${ctx.site}/${ctx.branch}/*`);
    if (resp.status === 202 && typeof resp.body?.links?.self === 'string') {
      const job = resp.body.links.self;
      const name = job.split('/').pop();
      if (job !== jobUrl(ctx, name)) {
        fail(`unexpected Code Sync job for ${ctx.branch}: ${job}`);
      }
      return { job, name };
    }
    if (!RETRY_STATUS.has(resp.status) || d.now() >= ctx.deadline) {
      fail(`Code Sync of ${ctx.branch} did not start: ${resp.status} ${resp.error}`.trim());
    }
    await d.sleep(d.pollMs);
  }
}

async function waitStopped(d, ctx, job) {
  for (;;) {
    const resp = await admin(d, ctx.key, 'GET', job);
    if (resp.status === 200 && resp.body?.state === 'stopped') {
      return;
    }
    if (d.now() >= ctx.deadline) {
      fail(`Code Sync job ${job} did not finish within ${d.syncTimeoutMs / 1000}s (${resp.body?.state ?? resp.status})`);
    }
    await d.sleep(d.pollMs);
  }
}

// A full sync of the branch that writes last. The push's own sync job can run at any
// time, so this isn't done until that job was seen and has stopped: before the first
// full sync (up to pushSyncGraceMs), or after it, until `pushBy`. A job that shows up
// after a full sync started gets another full sync. If the push's job never shows up by
// `pushBy`, this warns; a later one could still overwrite the sync.
export async function syncBranch({
  owner, site, key, branch, commit, since, pushBy,
}, deps = {}) {
  const d = withDefaults(deps);
  requireKey(key);
  if (!BRANCH.test(branch)) {
    fail(`invalid branch name: ${branch}`);
  }
  const ctx = {
    owner,
    site,
    key,
    branch,
    commit,
    since: since ?? d.now() - 2 * 60 * 1000,
    deadline: d.now() + d.syncTimeoutMs,
    shas: new Map(),
    own: new Set(),
  };
  const waitUntil = pushBy ?? d.now() + d.pushWaitMs;
  const graceUntil = Math.min(d.now() + d.pushSyncGraceMs, waitUntil);
  let jobs = await settle(d, ctx);
  while (!(await pushSeen(d, ctx, jobs)) && d.now() < graceUntil) {
    await d.sleep(d.pollMs);
    jobs = await settle(d, ctx);
  }
  const seen = new Set(jobs.map((job) => job.name));
  let started;
  let pushed;
  for (;;) {
    started = await startSync(d, ctx);
    ctx.own.add(started.name);
    await waitStopped(d, ctx, started.job);
    let later;
    for (;;) {
      jobs = await settle(d, ctx);
      later = jobs.filter((job) => !seen.has(job.name));
      pushed = await pushSeen(d, ctx, jobs);
      if (later.length || pushed || d.now() >= waitUntil) {
        break;
      }
      await d.sleep(d.pollMs);
    }
    if (!later.length) {
      break;
    }
    later.forEach((job) => seen.add(job.name));
    if (d.now() >= ctx.deadline) {
      fail(`Code Sync of ${branch}: jobs ${later.map((job) => job.name).join(', ')} ran after ${started.name} until the deadline`);
    }
    d.log(`Code Sync job ${later.map((job) => job.name).join(', ')} for ${branch} ran after ${started.name}; syncing again`);
  }
  if (!pushed) {
    d.log(`WARNING: no Code Sync job of the push (${commit.slice(0, 7)}) showed up for ${branch}. If AEM syncs the push later, it can overwrite this sync; check that aem.live serves the release (the collector's npm run verify-package-coverage).`);
  }
  const { job } = started;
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
  d.log(`Synced ${branch} at ${commit.slice(0, 7)}: ${progress.processed ?? '?'} resources (${started.name})`);
  return { job, progress };
}

export function servedUrl({
  owner, site, branch, host,
}, path) {
  return `https://${branch}--${site}--${owner}.${host}/${path}`;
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

export async function syncRelease({
  version, cwd = process.cwd(), key, manifestBytes: given,
}, deps = {}) {
  const d = withDefaults(deps);
  requireKey(key);
  const manifestBytes = given ?? readFileSync(join(cwd, DEFAULT_MANIFEST));
  const manifest = given ? parseManifest(given) : readManifest(cwd, DEFAULT_MANIFEST);
  if (manifest.version !== version) {
    fail(`${DEFAULT_MANIFEST} is for ${manifest.version}, not ${version}`);
  }
  const { owner, site } = siteFor(manifest.package);
  const [exact, ...aliases] = releaseBranches(version);
  // tagger.sh --exact pushed only the exact branch; the aliases still name the previous release.
  const heads = await headsAt(d, [exact]);
  const commit = heads.get(exact);
  const base = {
    owner,
    site,
    key,
    commit,
    manifestBytes,
    since: d.now() - 2 * 60 * 1000,
    pushBy: d.now() + d.pushWaitMs,
  };

  await syncBranch({ ...base, branch: exact }, d);
  await verifyServed(HOSTS.map((host) => ({
    ...base, branch: exact, host, files: manifest.files,
  })), d);

  if (!aliases.length) {
    d.log(`Verified ${manifest.package}@${version}: ${exact} serves all ${Object.keys(manifest.files).length} files on ${HOSTS.join(', ')}`);
    return;
  }

  // Loaders that request a file through an alias would get a 404 once it names this release.
  const missing = missingAliasFiles(await d.aliasRequests(d), manifest, version);
  if (missing.length) {
    fail(`${manifest.package}@${version} doesn't serve files that loaders request through its aliases: ${missing.join(', ')}. The aliases still name the previous release. Release the files again, or drop them from the collector's tools/alias-requests.json first, then run "Promote a published release".`);
  }

  // The exact branch is served: now move the aliases to it, then sync and check them.
  await d.promote(version, cwd);
  const promoted = await headsAt(d, aliases);
  const behind = aliases.filter((branch) => promoted.get(branch) !== commit);
  if (behind.length) {
    fail(`${behind.join(', ')} not at the release commit ${commit} of ${exact} after promoting`);
  }
  const aliasBase = { ...base, since: d.now() - 2 * 60 * 1000, pushBy: d.now() + d.pushWaitMs };
  await Promise.all(aliases.map((branch) => syncBranch({ ...aliasBase, branch }, d)));
  await verifyServed(aliases.flatMap((branch) => ALIAS_HOSTS.map((host) => ({
    ...aliasBase, branch, host,
  }))), d);
  const cached = HOSTS.filter((host) => !ALIAS_HOSTS.includes(host));
  const stale = (await Promise.all(aliases.flatMap((branch) => cached.map((host) => servedProblems({
    ...base, branch, host,
  }, d))))).flat();
  stale.forEach((problem) => d.log(`WARNING: ${problem}. Code Sync doesn't purge this cache; the collector there keeps resolving the alias to the release it has cached until the cache expires.`));

  d.log(`Verified ${manifest.package}@${version}: ${exact} serves all ${Object.keys(manifest.files).length} files on ${HOSTS.join(', ')}; ${aliases.join(', ')} serve its manifest on ${ALIAS_HOSTS.join(', ')}`);
}

// Recovery, for a release whose exact branch is published but whose aliases were not moved
// (the release job failed in between): the same steps, with the manifest from the branch.
export async function promoteRelease({ version, cwd = process.cwd(), key }, deps = {}) {
  const d = withDefaults(deps);
  requireKey(key);
  const [exact] = releaseBranches(version);
  const heads = await headsAt(d, [exact]);
  const manifestBytes = Buffer.from(await d.artifactManifest(exact, heads.get(exact), cwd));
  return syncRelease({
    version, cwd, key, manifestBytes,
  }, d);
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
  const pushBy = d.now() + d.pushWaitMs;
  await Promise.all(branches.map((branch) => syncBranch({
    owner, site, key, branch, commit: heads.get(branch), since, pushBy,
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
  } else if (command === 'promote' && args.length === 1) {
    await promoteRelease({ version: args[0], cwd, key });
  } else if (command === 'sync' && args.length > 0) {
    await syncBranches({ branches: args, cwd, key });
  } else {
    fail('usage: check | release <version> | promote <version> | sync <branch>...');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  });
}
