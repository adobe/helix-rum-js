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
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url);
const require = createRequire(new URL('package.json', root));
const configURL = new URL(existsSync(new URL('.releaserc.cjs', root))
  ? '.releaserc.cjs' : '.releaserc.js', root);
const { default: config } = await import(configURL.href);
const plugins = config.plugins.map((plugin) => (Array.isArray(plugin) ? plugin : [plugin, {}]));

test('release config and every configured plugin resolve without release credentials', () => {
  const paths = [fileURLToPath(root), dirname(require.resolve('semantic-release'))];
  plugins.forEach(([name]) => assert.doesNotThrow(() => require.resolve(name, { paths }), name));
});

test('release metadata is generated without committing to protected source branches', () => {
  assert.ok(plugins.some(([name]) => name === '@semantic-release/npm'));
  assert.ok(!plugins.some(([name]) => name === '@semantic-release/git'));
  const [, changelog] = plugins.find(([name]) => name === '@semantic-release/changelog');
  assert.equal(changelog.changelogFile, 'release-notes.md');
  const [, github] = plugins.find(([name]) => name === '@semantic-release/github');
  assert.ok(github.assets.some((asset) => asset.path === 'release-notes.md'));
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  assert.equal(pkg.devDependencies['@semantic-release/git'], undefined);
  assert.equal(pkg.scripts['semantic-release-dry'], undefined);
});

test('publishing uses the job token and remains explicitly paused by default', () => {
  const workflow = new URL(existsSync(new URL('.github/workflows/main.yaml', root))
    ? '.github/workflows/main.yaml' : '.github/workflows/semantic-release.yml', root);
  const text = readFileSync(workflow, 'utf8');
  // eslint-disable-next-line no-template-curly-in-string -- GitHub workflow syntax, not JavaScript.
  assert.ok(text.includes('GITHUB_TOKEN: ${{ github.token }}'));
  assert.ok(!text.includes('secrets.RELEASE_GITHUB_TOKEN'));
  assert.ok(!text.includes('ADOBE_BOT'));
  assert.ok(text.includes("vars.RELEASE_ENABLED == 'true'"));
  assert.ok(text.includes('contents: write'));
});

test('tagger release-branch pushes use the pinned publisher App token', (t) => {
  if (!existsSync(new URL('tagger.sh', root))) {
    t.skip('no tagger-backed release-* publication in this repository');
    return;
  }
  // Renovate bumps this pin, so require a full commit SHA that is the same in every
  // workflow instead of naming one SHA here.
  const workflows = new URL('.github/workflows/', root);
  const pins = readdirSync(workflows).filter((name) => /\.ya?ml$/.test(name)).flatMap((name) => [
    ...readFileSync(new URL(name, workflows), 'utf8')
      .matchAll(/uses:\s*['"]?actions\/create-github-app-token@([^\s'"#]+)/g),
  ].map(([, ref]) => ref));
  assert.ok(pins.length > 0, 'no workflow uses actions/create-github-app-token');
  pins.forEach((ref) => assert.match(ref, /^[0-9a-f]{40}$/, `create-github-app-token@${ref} is not a full commit SHA`));
  assert.equal(new Set(pins).size, 1, `create-github-app-token pins differ: ${[...new Set(pins)].join(', ')}`);
  const action = `actions/create-github-app-token@${pins[0]}`;
  /* eslint-disable no-template-curly-in-string -- GitHub workflow syntax, not JavaScript. */
  const inputs = [
    'client-id: ${{ vars.RELEASE_APP_CLIENT_ID }}',
    'private-key: ${{ secrets.RELEASE_APP_PRIVATE_KEY }}',
    'permission-contents: write',
  ];
  const checkoutToken = 'token: ${{ steps.publisher.outputs.token }}';
  /* eslint-enable no-template-curly-in-string */
  ['.github/workflows/main.yaml', '.github/workflows/verify-release-auth.yml', '.github/workflows/promote-release.yml'].forEach((file) => {
    const text = readFileSync(new URL(file, root), 'utf8');
    // Look only at the publishing job, which starts at its release environment.
    const job = text.slice(text.indexOf('environment: release'));
    assert.ok(text.includes('environment: release'), `${file} must use the release environment`);
    const mint = job.indexOf('id: publisher');
    assert.ok(mint >= 0, `${file} must mint a publisher token in the release job`);
    assert.ok(job.includes(action), `${file} must use the SHA-pinned token action`);
    inputs.forEach((input) => assert.ok(job.includes(input), `${file}: ${input}`));
    const checkout = job.indexOf('actions/checkout');
    assert.ok(checkout > mint, `${file} must mint the token before checkout`);
    assert.ok(job.slice(checkout).includes(checkoutToken), `${file} must check out with it`);
  });
});

test('releases publish a manifest of every built file', async (t) => {
  if (!existsSync(new URL('tagger.sh', root))) {
    t.skip('no tagger-backed release-* publication in this repository');
    return;
  }
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  assert.match(pkg.scripts.prepack, /&& node release-manifest\.mjs write$/);
  const { BUILD_ROOTS } = await import(new URL('release-manifest.mjs', root).href);
  assert.ok(BUILD_ROOTS[pkg.name], `release-manifest.mjs has build roots for ${pkg.name}`);
  const [, exec] = plugins.find(([name]) => name === '@semantic-release/exec');
  // eslint-disable-next-line no-template-curly-in-string -- semantic-release template syntax.
  assert.ok(exec.publishCmd.startsWith('./tagger.sh ${nextRelease.version} --manifest release-manifest.json '));
  assert.ok(exec.publishCmd.endsWith(' --exact --push'), 'the aliases move only after the exact branch is verified');
  // The write-once check runs in verifyRelease, before npm and GitHub publish anything.
  // eslint-disable-next-line no-template-curly-in-string -- semantic-release template syntax.
  assert.equal(exec.verifyReleaseCmd, './tagger.sh ${nextRelease.version} --check');
  const [, github] = plugins.find(([name]) => name === '@semantic-release/github');
  assert.ok(github.assets.some((asset) => asset.path === 'release-manifest.json'));
  assert.ok(readFileSync(new URL('.gitignore', root), 'utf8').split('\n').includes('/release-manifest.json'));
});

test('every release syncs its branches to aem.live and checks what is served', (t) => {
  if (!existsSync(new URL('tagger.sh', root))) {
    t.skip('no tagger-backed release-* publication in this repository');
    return;
  }
  /* eslint-disable no-template-curly-in-string -- semantic-release and workflow syntax. */
  const execs = plugins.filter(([name]) => name === '@semantic-release/exec').map(([, c]) => c);
  const tagger = execs.findIndex((c) => (c.publishCmd || '').startsWith('./tagger.sh '));
  const sync = execs.findIndex((c) => c.publishCmd === 'node release-sync.mjs release ${nextRelease.version}');
  // semantic-release runs the publish step of each plugin in the order listed.
  assert.ok(tagger >= 0 && sync > tagger, 'release-sync.mjs must run after tagger.sh pushed the branches');
  assert.equal(execs[sync].verifyConditionsCmd, 'node release-sync.mjs check');
  const key = 'AEM_ADMIN_API_KEY: ${{ secrets.AEM_ADMIN_API_KEY }}';
  /* eslint-enable no-template-curly-in-string */
  const main = readFileSync(new URL('.github/workflows/main.yaml', root), 'utf8');
  const release = main.slice(main.indexOf('environment: release'));
  assert.ok(release.slice(release.indexOf('npm run semantic-release')).includes(key), 'the release step gets the key');
  assert.equal(main.split(key).length, 2, 'only the release step gets the key');
  const canary = readFileSync(new URL('.github/workflows/verify-release-auth.yml', root), 'utf8');
  assert.ok(canary.includes(key));
  assert.ok(canary.indexOf('node release-sync.mjs sync "$branch"') > canary.indexOf('./tagger.sh "$version" "$probe" --push'));
});

test('a published release whose aliases did not move can be promoted from main', (t) => {
  if (!existsSync(new URL('tagger.sh', root))) {
    t.skip('no tagger-backed release-* publication in this repository');
    return;
  }
  const text = readFileSync(new URL('.github/workflows/promote-release.yml', root), 'utf8');
  assert.ok(text.includes('workflow_dispatch:'));
  assert.ok(text.includes("if: github.ref == 'refs/heads/main'"));
  assert.ok(text.includes('environment: release'));
  assert.ok(text.includes('fetch-depth: 0'));
  /* eslint-disable no-template-curly-in-string -- GitHub workflow syntax. */
  assert.ok(text.includes('VERSION: ${{ inputs.version }}'));
  assert.ok(text.includes('AEM_ADMIN_API_KEY: ${{ secrets.AEM_ADMIN_API_KEY }}'));
  // The input reaches the script only through the environment.
  const run = text.slice(text.indexOf('run: |'));
  assert.ok(!run.includes('${{'));
  /* eslint-enable no-template-curly-in-string */
  assert.ok(run.includes('node release-sync.mjs promote "$VERSION"'));
});
