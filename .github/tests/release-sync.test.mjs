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
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ALIAS_HOSTS, ALIAS_REQUESTS_URL, HOSTS, checkKey, missingAliasFiles, promoteRelease,
  releaseBranches, siteFor, syncBranches, syncRelease,
} from '../../release-sync.mjs';

const root = new URL('../../', import.meta.url);
const pkgName = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).name;
const { site } = siteFor(pkgName);
const KEY = 'aem-key-under-test-must-not-leak';
const COMMIT = 'c0ffee'.padEnd(40, '0');
const T0 = Date.parse('2026-12-02T15:00:00Z');

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function digest(text) {
  const bytes = Buffer.from(text);
  return { integrity: `sha384-${createHash('sha384').update(bytes).digest('base64')}`, size: bytes.length };
}

// A release on disk, the admin API, and the three hosts serving its branches.
function world(t, { version = '2.18.1', commit = COMMIT } = {}) {
  const cwd = tempDir(t, 'rum-release-sync-');
  const content = { 'dist/a.js': `// a ${version}\n`, 'dist/b.js': `// b ${version}\n` };
  const manifest = {
    schema: 1,
    package: pkgName,
    version,
    source: { commit: '5'.repeat(40) },
    files: Object.fromEntries(Object.entries(content).map(([p, c]) => [p, digest(c)])),
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(join(cwd, 'release-manifest.json'), manifestText);
  writeFileSync(join(cwd, 'package.json'), `${JSON.stringify({ name: pkgName, version })}\n`);

  const branches = releaseBranches(version);
  const [exactBranch, ...aliasBranches] = branches;
  // tagger.sh --exact pushed the exact branch; the aliases still name the previous release.
  const PREVIOUS = 'b0'.padEnd(40, '0');
  const heads = new Map(branches.map((b) => [b, b === exactBranch ? commit : PREVIOUS]));
  const served = new Map();
  const serve = (host, branch, files) => served.set(`${host} ${branch}`, files);
  const release = { 'release-manifest.json': manifestText, ...content };
  HOSTS.forEach((host) => branches.forEach((b) => serve(host, b, release)));
  // A stale copy of the previous release, as Code Sync's seeding leaves it.
  const previous = {
    ...release,
    'release-manifest.json': manifestText.replace(`"version": "${version}"`, '"version": "2.18.0"'),
    'dist/b.js': '// b 2.18.0\n',
  };

  const w = {
    cwd,
    manifestText,
    heads,
    serve,
    release,
    previous,
    jobs: [],
    calls: [],
    logs: [],
    now: T0,
    jobSha: () => commit,
    jobFailed: 0,
    postStatus: [],
    profile: { roles: ['develop'], exp: Math.floor(T0 / 1000) + 365 * 86400 },
    served,
  };
  const json = (status, body, headers = {}) => new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json', ...headers },
  });
  const jobView = (job) => ({
    name: job.name, branch: job.branch, time: new Date(job.time).toISOString(), state: w.now >= job.stopAt ? 'stopped' : 'running',
  });
  w.addJob = (branch, { time = w.now, runMs = 6000, sha = w.jobSha(branch) } = {}) => {
    const job = {
      name: `job-${w.jobs.length + 1}`, branch, time, stopAt: time + runMs, sha,
    };
    w.jobs.push(job);
    return job;
  };
  w.fetch = async (url, opts = {}) => {
    const method = opts.method ?? 'GET';
    const auth = opts.headers?.authorization;
    const u = new URL(url);
    w.calls.push({
      url, method, auth, at: w.now,
    });
    if (url === ALIAS_REQUESTS_URL) {
      w.aliasRequestReads += 1;
      return w.aliasRequestsResponse();
    }
    if (u.host !== 'admin.hlx.page') {
      const [, branch, s, owner, host] = /^([^.]+)--([^.]+)--([^.]+)\.(.+)$/.exec(u.host);
      assert.equal(`${s} ${owner}`, `${site} adobe`);
      const files = served.get(`${host} ${branch}`) ?? {};
      const body = files[u.pathname.slice(1)];
      return body === undefined ? new Response('', { status: 404 }) : new Response(body);
    }
    if (auth !== `token ${KEY}`) {
      return json(401, {}, { 'x-error': 'not authenticated' });
    }
    let m = /^\/code\/adobe\/([^/]+)\/([^/]+)\/\*$/.exec(u.pathname);
    if (m && method === 'POST') {
      assert.equal(m[1], site);
      const status = w.postStatus.shift();
      if (status) {
        return json(status, {}, { 'x-error': `status ${status}` });
      }
      const job = w.addJob(m[2]);
      return json(202, {
        job: { name: job.name, state: 'created' },
        links: { self: `https://admin.hlx.page/job/adobe/${site}/${m[2]}/code/${job.name}` },
      });
    }
    if (u.pathname === `/job/adobe/${site}/${u.pathname.split('/')[4]}/code` && method === 'GET') {
      // Site-wide, like the real list; a job shows up once it was created.
      return json(200, { topic: 'code', jobs: w.jobs.filter((job) => job.time <= w.now).map(jobView) });
    }
    m = /^\/job\/adobe\/[^/]+\/([^/]+)\/code\/([^/]+)(\/details)?$/.exec(u.pathname);
    if (m) {
      const job = w.jobs.find((j) => j.name === m[2]);
      const view = jobView(job);
      return json(200, m[3] ? {
        state: view.state,
        progress: { total: 3, processed: 3, failed: w.jobFailed },
        data: { phase: view.state === 'stopped' ? 'completed' : 'sync', sha: job.sha },
      } : { state: view.state });
    }
    if (u.pathname === `/profile/adobe/${site}/main`) {
      return json(200, { status: 200, profile: w.profile });
    }
    return json(404, {}, { 'x-error': 'no route' });
  };
  w.deps = {
    fetch: w.fetch,
    now: () => w.now,
    sleep: async (ms) => { w.now += ms; },
    log: (message) => w.logs.push(message),
    remoteHeads: async (bs) => new Map(bs.filter((b) => heads.has(b))
      .map((b) => [b, heads.get(b)])),
    // tagger.sh --promote: moves the aliases, and their pushes start sync jobs.
    promote: async (v) => {
      w.promotions.push({ version: v, at: w.now, calls: w.calls.length });
      aliasBranches.forEach((b) => {
        heads.set(b, commit);
        w.addJob(b, { time: w.now + 500 });
      });
    },
    artifactManifest: async (branch, sha) => {
      w.artifactReads.push({ branch, sha });
      return Buffer.from(manifestText);
    },
  };
  w.promotions = [];
  w.artifactReads = [];
  // The collector's list: this package's ^2 loaders request dist/a.js.
  w.aliasRequests = { [site]: { '^2': ['dist/a.js'] }, other: { '^2': ['dist/not-ours.js'] } };
  w.aliasRequestReads = 0;
  w.aliasRequestsResponse = () => new Response(JSON.stringify(w.aliasRequests));
  w.posts = () => w.calls.filter((c) => c.method === 'POST').map((c) => c.url.split('/')[6]);
  w.assertNoLeak = (error) => {
    assert.ok(!JSON.stringify(w.logs).includes(KEY), 'key in logs');
    assert.ok(!(error?.message ?? '').includes(KEY), 'key in error');
    w.calls.filter((c) => !c.url.startsWith('https://admin.hlx.page/')).forEach((c) => assert.equal(c.auth, undefined, c.url));
  };
  return w;
}

test('release branches are the ones tagger.sh pushes', (t) => {
  const dir = tempDir(t, 'rum-release-sync-tagger-');
  const env = {
    ...process.env,
    PATH: `/usr/bin:/bin:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Release test',
    GIT_AUTHOR_EMAIL: 'release-test@example.com',
    GIT_COMMITTER_NAME: 'Release test',
    GIT_COMMITTER_EMAIL: 'release-test@example.com',
  };
  const run = (cmd, args) => spawnSync(cmd, args, { cwd: dir, env, encoding: 'utf8' });
  copyFileSync(fileURLToPath(new URL('tagger.sh', root)), join(dir, 'tagger.sh'));
  writeFileSync(join(dir, 'file.txt'), 'x\n');
  ['init -q -b main', 'add tagger.sh file.txt', 'commit -q -m source'].forEach((args) => {
    const result = run('/usr/bin/git', args.split(' '));
    assert.equal(result.status, 0, result.stderr);
  });
  ['2.18.1', '10.0.12', '0.0.0-auth.123', '2.4.0-rc.1'].forEach((version) => {
    const result = run('/bin/bash', ['tagger.sh', version, 'file.txt']);
    assert.equal(result.status, 0, result.stderr);
    const refs = result.stdout.split('\n').filter((l) => l.startsWith('  refs/heads/')).map((l) => l.trim().slice('refs/heads/'.length));
    assert.deepEqual(releaseBranches(version), refs, version);
  });
  ['2.4.0-rc-1', '2.4.0+build', 'v2.4.0', '2.4'].forEach((version) => {
    assert.notEqual(run('/bin/bash', ['tagger.sh', version, 'file.txt']).status, 0, version);
    assert.throws(() => releaseBranches(version), /unsupported version/, version);
  });
});

test('the AEM site is the package name without the scope', () => {
  assert.deepEqual(siteFor('@adobe/helix-rum-enhancer'), { owner: 'adobe', site: 'helix-rum-enhancer' });
  assert.throws(() => siteFor('helix-rum-js'), /cannot derive/);
});

test('check: accepts a develop key and warns before it expires', async (t) => {
  const w = world(t);
  await checkKey({ owner: 'adobe', site, key: KEY }, w.deps);
  assert.match(w.logs.at(-1), /\(develop\) is valid until 2027-12-02/);
  w.profile.exp = Math.floor(T0 / 1000) + 10 * 86400;
  await checkKey({ owner: 'adobe', site, key: KEY }, w.deps);
  assert.match(w.logs.at(-1), /^WARNING: .* expires on 2026-12-12, in 10 days/);
  w.assertNoLeak();
});

test('check: refuses a missing, foreign or under-privileged key', async (t) => {
  const w = world(t);
  await assert.rejects(checkKey({ owner: 'adobe', site, key: '' }, w.deps), /AEM_ADMIN_API_KEY is not set/);
  assert.equal(w.calls.length, 0);
  const error = await checkKey({ owner: 'adobe', site, key: 'another-site-key' }, w.deps).catch((e) => e);
  assert.match(error.message, /not valid for adobe\/.*: 401 not authenticated/);
  w.profile.roles = ['basic_author'];
  await assert.rejects(checkKey({ owner: 'adobe', site, key: KEY }, w.deps), /has roles basic_author; Code Sync needs develop/);
  w.assertNoLeak(error);
});

test('release: full sync of the exact branch, check on every host, then the aliases', async (t) => {
  const w = world(t);
  const [exact, ...aliases] = releaseBranches('2.18.1');
  // tagger.sh --exact started the exact branch's sync job a moment ago; the aliases' jobs
  // start when they are promoted.
  w.addJob(exact, { time: T0 - 1000, runMs: 8000 });
  await syncRelease({ version: '2.18.1', cwd: w.cwd, key: KEY }, w.deps);

  const posts = w.posts();
  assert.deepEqual(posts[0], exact);
  assert.deepEqual(posts.slice(1).sort(), [...aliases].sort());
  const firstPost = w.calls.find((c) => c.method === 'POST');
  assert.ok(firstPost.at >= T0 + 7000, 'the full sync starts after the push sync job stopped');
  // Every file of the exact branch on every host, then the aliases are promoted, then synced.
  assert.equal(w.promotions.length, 1);
  const [{ calls: promotedAt }] = w.promotions;
  const checked = w.calls.slice(0, promotedAt).filter((c) => c.url.includes(`${exact}--`)).map((c) => new URL(c.url));
  HOSTS.forEach((host) => ['release-manifest.json', 'dist/a.js', 'dist/b.js'].forEach((p) => {
    assert.ok(checked.some((u) => u.host.endsWith(`.${host}`) && u.pathname === `/${p}`), `${host} ${p}`);
  }));
  const aliasPost = w.calls.findIndex((c) => c.method === 'POST' && c.url.includes(`/${aliases[0]}/`));
  assert.ok(aliasPost >= promotedAt, 'aliases are synced only after they are promoted');
  assert.ok(!w.calls.slice(0, promotedAt).some((c) => aliases.some((b) => c.url.includes(`${b}--`) || c.url.includes(`/${b}/`))), 'nothing touches an alias before it is promoted');
  assert.match(w.logs.at(-1), new RegExp(`^Verified ${pkgName}@2.18.1: ${exact} serves all 2 files`));
  assert.ok(!w.logs.some((l) => l.startsWith('WARNING: no Code Sync job of the push')), w.logs.join('\n'));
  assert.ok(w.now < T0 + 60000, `done at +${w.now - T0}ms, without waiting for the push jobs again`);
  w.assertNoLeak();
});

test('release: waits for the push sync job to appear, but not forever', async (t) => {
  const w = world(t, { version: '2.19.0-rc.1' });
  const [exact] = releaseBranches('2.19.0-rc.1');
  await syncRelease({ version: '2.19.0-rc.1', cwd: w.cwd, key: KEY }, w.deps);
  assert.deepEqual(w.posts(), [exact]);
  const post = w.calls.find((c) => c.method === 'POST');
  assert.ok(post.at >= T0 + 30000 && post.at < T0 + 40000, `POST at +${post.at - T0}ms`);
  // Its own full sync synced the pushed commit too, but isn't the push's job.
  const warning = w.logs.findIndex((l) => l.startsWith(`WARNING: no Code Sync job of the push (c0ffee0) showed up for ${exact}.`));
  assert.ok(warning >= 0, w.logs.join('\n'));
  assert.ok(w.now >= T0 + 3 * 60000 && w.now < T0 + 4 * 60000, `done at +${w.now - T0}ms`);
  assert.ok(w.logs.findIndex((l) => l.startsWith('Verified ')) > warning);
});

test('release: a push sync job that shows up after the full sync stopped gets another full sync', async (t) => {
  const w = world(t, { version: '2.19.0-rc.1' });
  const [exact] = releaseBranches('2.19.0-rc.1');
  // The push's job shows up 90s late: after the grace period and after the first full
  // sync (job-2) stopped.
  const late = w.addJob(exact, { time: T0 + 90000, runMs: 5000 });
  await syncRelease({ version: '2.19.0-rc.1', cwd: w.cwd, key: KEY }, w.deps);
  const posts = w.calls.filter((c) => c.method === 'POST');
  assert.deepEqual(w.posts(), [exact, exact]);
  assert.ok(posts[0].at < T0 + 40000, `first POST at +${posts[0].at - T0}ms`);
  assert.ok(posts[1].at >= late.stopAt, 'the second full sync starts after the late push job stopped');
  assert.ok(w.logs.includes(`Code Sync job ${late.name} for ${exact} ran after job-2; syncing again`), w.logs.join('\n'));
  assert.match(w.logs.find((l) => l.startsWith(`Synced ${exact}`)), /\(job-3\)$/);
  assert.ok(!w.logs.some((l) => l.startsWith('WARNING: no Code Sync job of the push')));
  // Every file is checked after the last full sync.
  const verified = w.calls.filter((c) => c.url.includes(`${exact}--`) && c.at >= posts[1].at);
  assert.ok(verified.length >= HOSTS.length * 3, `${verified.length} checks after the last sync`);
});

test('release: a recent job of another commit is not the push sync job', async (t) => {
  const w = world(t, { version: '2.19.0-rc.1' });
  const [exact] = releaseBranches('2.19.0-rc.1');
  // A manual sync of an older commit a minute ago, then the push's own job, 10s late.
  w.addJob(exact, { time: T0 - 60000, sha: 'a'.repeat(40) });
  w.addJob(exact, { time: T0 + 10000, runMs: 5000 });
  await syncRelease({ version: '2.19.0-rc.1', cwd: w.cwd, key: KEY }, w.deps);
  assert.deepEqual(w.posts(), [exact]);
  const post = w.calls.find((c) => c.method === 'POST');
  assert.ok(post.at >= T0 + 15000 && post.at < T0 + 30000, `POST at +${post.at - T0}ms`);
});

test('release: a sync job that shows up after the full sync started gets another full sync', async (t) => {
  const w = world(t, { version: '2.19.0-rc.1' });
  const [exact] = releaseBranches('2.19.0-rc.1');
  const { fetch } = w.deps;
  let late;
  w.deps.fetch = async (url, opts) => {
    const resp = await fetch(url, opts);
    if (!late && opts?.method === 'POST') {
      // The push's sync job, delayed past the grace period, starts right after ours.
      late = w.addJob(exact, { time: w.now + 1000, runMs: 9000 });
    }
    return resp;
  };
  await syncRelease({ version: '2.19.0-rc.1', cwd: w.cwd, key: KEY }, w.deps);
  assert.deepEqual(w.posts(), [exact, exact]);
  assert.ok(w.logs.includes(`Code Sync job ${late.name} for ${exact} ran after job-1; syncing again`), w.logs.join('\n'));
  const second = w.calls.filter((c) => c.method === 'POST')[1];
  assert.ok(second.at >= late.stopAt, 'the second full sync starts after the late job stopped');
  assert.match(w.logs.find((l) => l.startsWith(`Synced ${exact}`)), /\(job-3\)$/);
});

test('release: waits until aem.live serves the release', async (t) => {
  const w = world(t);
  const [exact] = releaseBranches('2.18.1');
  w.serve('aem-fastly.live', exact, w.previous);
  const { fetch } = w.deps;
  let fresh = 0;
  w.deps.fetch = async (url, opts) => {
    if (url.startsWith(`https://${exact}--`) && url.includes('.aem-fastly.live/release-manifest.json')) {
      fresh += 1;
      if (fresh === 3) {
        w.serve('aem-fastly.live', exact, w.release);
      }
    }
    return fetch(url, opts);
  };
  await syncRelease({ version: '2.18.1', cwd: w.cwd, key: KEY }, w.deps);
  assert.equal(w.logs.filter((l) => l.startsWith('Waiting for aem.live')).length, 2);
});

test('release: fails when the exact branch keeps serving another release', async (t) => {
  const w = world(t);
  const [exact, ...aliases] = releaseBranches('2.18.1');
  w.serve('aem.live', exact, w.previous);
  const error = await syncRelease({ version: '2.18.1', cwd: w.cwd, key: KEY }, w.deps).catch((e) => e);
  assert.match(error.message, /does not serve the release after 12 checks/);
  assert.match(error.message, new RegExp(`aem.live ${exact}: release-manifest.json is version 2.18.0, not the published manifest`));
  assert.match(error.message, new RegExp(`aem.live ${exact}: dist/b.js does not match the manifest`));
  assert.ok(!error.message.includes('dist/a.js'));
  assert.deepEqual(w.posts(), [exact], 'aliases stay unsynced');
  assert.ok(!aliases.some((b) => w.calls.some((c) => c.url.includes(`${b}--`))));
  w.assertNoLeak(error);
});

test('release: a stale alias fails where Code Sync purges, and only warns on Cloudflare', async (t) => {
  const w = world(t);
  const [, minor, major] = releaseBranches('2.18.1');
  w.serve('aem-cloudflare.live', major, w.previous);
  await syncRelease({ version: '2.18.1', cwd: w.cwd, key: KEY }, w.deps);
  assert.ok(w.logs.some((l) => l.startsWith(`WARNING: aem-cloudflare.live ${major}: release-manifest.json is version 2.18.0`)));
  assert.deepEqual(ALIAS_HOSTS, HOSTS.filter((h) => h !== 'aem-cloudflare.live'));

  const w2 = world(t);
  w2.serve('aem-fastly.live', minor, w2.previous);
  await assert.rejects(
    syncRelease({ version: '2.18.1', cwd: w2.cwd, key: KEY }, w2.deps),
    new RegExp(`aem-fastly.live ${minor}: release-manifest.json is version 2.18.0`),
  );
});

test('release: the sync job must have synced the pushed commit, without failures', async (t) => {
  const w = world(t);
  w.jobSha = () => 'f'.repeat(40);
  await assert.rejects(
    syncRelease({ version: '2.18.1', cwd: w.cwd, key: KEY }, w.deps),
    new RegExp(`synced ${'f'.repeat(40)}, expected ${COMMIT}`),
  );
  const w2 = world(t);
  w2.jobFailed = 1;
  await assert.rejects(syncRelease({ version: '2.18.1', cwd: w2.cwd, key: KEY }, w2.deps), /1 of 3 resources failed/);
});

test('release: retries a busy admin API, but not a refusal', async (t) => {
  const w = world(t);
  w.postStatus = [409, 503];
  await syncRelease({ version: '2.18.1', cwd: w.cwd, key: KEY }, w.deps);
  assert.equal(w.calls.filter((c) => c.method === 'POST').length, 5);

  const w2 = world(t);
  w2.postStatus = [403];
  const error = await syncRelease({ version: '2.18.1', cwd: w2.cwd, key: KEY }, w2.deps).catch((e) => e);
  assert.match(error.message, /Code Sync of release-2-18-1 did not start: 403 status 403/);
  assert.equal(w2.calls.filter((c) => c.method === 'POST').length, 1);
  w2.assertNoLeak(error);
});

test('release: refuses before any request when inputs are inconsistent', async (t) => {
  const w = world(t);
  await assert.rejects(syncRelease({ version: '2.18.1', cwd: w.cwd, key: undefined }, w.deps), /AEM_ADMIN_API_KEY is not set/);
  await assert.rejects(syncRelease({ version: '2.18.2', cwd: w.cwd, key: KEY }, w.deps), /release-manifest.json is for 2.18.1, not 2.18.2/);
  w.heads.delete('release-2-18-1');
  await assert.rejects(syncRelease({ version: '2.18.1', cwd: w.cwd, key: KEY }, w.deps), /not on origin: release-2-18-1/);
  assert.equal(w.calls.length, 0);
});

test('sync: the delivery canary syncs its branch at the pushed commit', async (t) => {
  const w = world(t);
  w.heads.set('release-0-0-0-auth-42', COMMIT);
  w.addJob('release-0-0-0-auth-42', { time: T0 - 500 });
  await syncBranches({ branches: ['release-0-0-0-auth-42'], cwd: w.cwd, key: KEY }, w.deps);
  assert.deepEqual(w.posts(), ['release-0-0-0-auth-42']);
  assert.match(w.logs.at(-1), /^Synced release-0-0-0-auth-42 at c0ffee0/);
  await assert.rejects(syncBranches({ branches: ['../main'], cwd: w.cwd, key: KEY }, w.deps), /invalid branch name/);
});

test('release: the aliases are not promoted while the exact branch is not served', async (t) => {
  const w = world(t);
  const [exact] = releaseBranches('2.18.1');
  w.serve('aem.live', exact, w.previous);
  await assert.rejects(syncRelease({ version: '2.18.1', cwd: w.cwd, key: KEY }, w.deps), /does not serve the release/);
  assert.deepEqual(w.promotions, []);
  assert.equal(w.heads.get('release-2-x'), 'b0'.padEnd(40, '0'));
});

test('release: fails when promoting did not move every alias', async (t) => {
  const w = world(t);
  w.deps.promote = async () => {
    w.heads.set('release-2-18-x', COMMIT);
  };
  await assert.rejects(
    syncRelease({ version: '2.18.1', cwd: w.cwd, key: KEY }, w.deps),
    new RegExp(`release-2-x not at the release commit ${COMMIT} of release-2-18-1 after promoting`),
  );
  const failing = world(t);
  failing.deps.promote = async () => {
    throw new Error('tagger: stale lease');
  };
  await assert.rejects(syncRelease({ version: '2.18.1', cwd: failing.cwd, key: KEY }, failing.deps), /stale lease/);
  assert.deepEqual(failing.posts(), ['release-2-18-1']);
});

test('release: a prerelease has no aliases to promote', async (t) => {
  const w = world(t, { version: '2.19.0-rc.1' });
  await syncRelease({ version: '2.19.0-rc.1', cwd: w.cwd, key: KEY }, w.deps);
  assert.deepEqual(w.promotions, []);
  assert.match(w.logs.at(-1), /^Verified .*@2\.19\.0-rc\.1: release-2-19-0-rc-1 serves all 2 files/);
});

test('promote: finishes a published release from its exact branch, without a build', async (t) => {
  const w = world(t);
  rmSync(join(w.cwd, 'release-manifest.json'));
  await promoteRelease({ version: '2.18.1', cwd: w.cwd, key: KEY }, w.deps);
  assert.deepEqual(w.artifactReads, [{ branch: 'release-2-18-1', sha: COMMIT }]);
  assert.equal(w.promotions.length, 1);
  assert.equal(w.heads.get('release-2-x'), COMMIT);
  assert.match(w.logs.at(-1), /^Verified .*@2\.18\.1/);
  // The branch's manifest must be this version's.
  const other = world(t);
  other.deps.artifactManifest = async () => Buffer.from('{"schema":1,"version":"2.18.0","package":"@adobe/helix-rum-js","files":{}}');
  await assert.rejects(promoteRelease({ version: '2.18.1', cwd: other.cwd, key: KEY }, other.deps), /is for 2\.18\.0, not 2\.18\.1/);
  other.deps.artifactManifest = async () => Buffer.from('not json');
  await assert.rejects(promoteRelease({ version: '2.18.1', cwd: other.cwd, key: KEY }, other.deps), /is not JSON/);
  assert.deepEqual(other.promotions, []);
});

test('release: the aliases stay put when the release lacks a file loaders request through them', async (t) => {
  const w = world(t);
  w.aliasRequests[site]['^2'].push('dist/removed.js');
  w.aliasRequests[site]['~2.18'] = ['dist/a.js', 'dist/gone.js'];
  const error = await syncRelease({ version: '2.18.1', cwd: w.cwd, key: KEY }, w.deps).catch((e) => e);
  assert.match(error.message, new RegExp(`${pkgName}@2.18.1 doesn't serve files that loaders request through its aliases: \\^2/dist/removed.js, ~2.18/dist/gone.js\\. The aliases still name the previous release`));
  assert.match(error.message, /Promote a published release/);
  assert.deepEqual(w.promotions, []);
  // The exact branch was still synced and verified first.
  assert.deepEqual(w.posts(), ['release-2-18-1']);
  assert.equal(w.aliasRequestReads, 1);
  w.assertNoLeak(error);
});

test('release: fails before promoting when the collector list cannot be read', async (t) => {
  for (const [response, message] of [
    [() => new Response('', { status: 404 }), /cannot read .*alias-requests\.json: 404/],
    [() => { throw new TypeError('fetch failed'); }, /cannot read .*alias-requests\.json: fetch failed/],
    [() => new Response('{"helix-rum-js":["dist/a.js"],"helix-rum-enhancer":["src/index.js"]}'), /the alias request list has no object of spec: files for helix-rum-(js|enhancer)/],
    [() => new Response(JSON.stringify({ [site]: { '^2': 'dist/a.js' } })), /alias requests for helix-rum-(js|enhancer) \^2 are not a list of files/],
    [() => new Response('null'), /the alias request list is not an object of packages/],
    [() => new Response('[]'), /the alias request list is not an object of packages/],
    [() => new Response('{}'), /the alias request list has no object of spec: files for helix-rum-(js|enhancer)/],
    [() => new Response(JSON.stringify({ [site]: null })), /the alias request list has no object of spec: files for/],
    [() => new Response(JSON.stringify({ [site]: { '^2': null } })), /\^2 are not a list of files/],
    [() => new Response(JSON.stringify({ [site]: { '^2': [''] } })), /\^2 are not a list of files/],
    [() => new Response('<html>rate limited</html>'), /cannot read .*alias-requests\.json: not JSON/],
  ]) {
    const w = world(t);
    w.aliasRequestsResponse = response;
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(syncRelease({ version: '2.18.1', cwd: w.cwd, key: KEY }, w.deps), message);
    assert.deepEqual(w.promotions, []);
  }
});

test('release: retries the collector list after a passing failure, then promotes', async (t) => {
  for (const failure of [
    () => new Response('', { status: 429 }),
    () => new Response('', { status: 503 }),
    () => { throw new TypeError('fetch failed'); },
  ]) {
    const w = world(t);
    const list = w.aliasRequestsResponse;
    w.aliasRequestsResponse = () => (w.aliasRequestReads === 1 ? failure() : list());
    // eslint-disable-next-line no-await-in-loop
    await syncRelease({ version: '2.18.1', cwd: w.cwd, key: KEY }, w.deps);
    assert.equal(w.aliasRequestReads, 2);
    assert.equal(w.promotions.length, 1);
  }
});

test('release: a collector list that keeps failing stops the promotion within a minute', async (t) => {
  for (const [response, reads, message] of [
    [() => new Response('', { status: 429 }), 6, /cannot read .*alias-requests\.json: 429/],
    [() => { throw new TypeError('fetch failed'); }, 6, /cannot read .*alias-requests\.json: fetch failed/],
    [() => new Response('', { status: 404 }), 1, /cannot read .*alias-requests\.json: 404/],
    [() => new Response('<html></html>'), 1, /not JSON/],
  ]) {
    const w = world(t);
    w.aliasRequestsResponse = response;
    // eslint-disable-next-line no-await-in-loop
    const error = await syncRelease({ version: '2.18.1', cwd: w.cwd, key: KEY }, w.deps)
      .catch((e) => e);
    assert.match(error.message, message);
    const times = w.calls.filter((c) => c.url === ALIAS_REQUESTS_URL).map((c) => c.at);
    assert.equal(times.length, reads);
    assert.ok(times.at(-1) - times[0] < 60 * 1000);
    assert.deepEqual(w.promotions, []);
    w.assertNoLeak(error);
  }
});

test('release: a prerelease has no aliases, so the list is not read', async (t) => {
  const w = world(t, { version: '2.19.0-rc.1' });
  w.aliasRequests[site]['^2'].push('dist/removed.js');
  await syncRelease({ version: '2.19.0-rc.1', cwd: w.cwd, key: KEY }, w.deps);
  assert.equal(w.aliasRequestReads, 0);
});

test('missingAliasFiles checks the ^major and ~major.minor specs of this package only', () => {
  const manifest = { package: '@adobe/helix-rum-js', files: { 'dist/a.js': {}, 'dist/b.js': {} } };
  const requests = {
    'helix-rum-js': {
      '^2': ['dist/a.js', 'dist/c.js'], '^1': ['src/index.js'], '~2.18': ['dist/b.js'], '~2.17': ['dist/d.js'],
    },
    'helix-rum-enhancer': { '^2': ['src/index.js'] },
  };
  assert.deepEqual(missingAliasFiles(requests, manifest, '2.18.1'), ['^2/dist/c.js']);
  assert.deepEqual(missingAliasFiles(requests, manifest, '2.17.4'), ['^2/dist/c.js', '~2.17/dist/d.js']);
  assert.deepEqual(missingAliasFiles(requests, manifest, '3.0.0'), []);
  assert.deepEqual(missingAliasFiles({ 'helix-rum-js': {} }, manifest, '2.18.1'), []);
  assert.throws(() => missingAliasFiles({}, manifest, '2.18.1'), /no object of spec: files for helix-rum-js/);
  // Own entries only: a file named like an Object.prototype member isn't "served".
  assert.deepEqual(missingAliasFiles({ 'helix-rum-js': { '^2': ['constructor'] } }, manifest, '2.18.1'), ['^2/constructor']);
});
