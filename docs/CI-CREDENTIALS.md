# CI and release authorization

## Selected authorization model

- npm publication uses OIDC through a trusted publisher requiring the GitHub `release` environment. `main` needs no npm token; `1.x` is frozen (see below).
- GitHub API calls (releases, comments) use the job's short-lived `github.token` / `GITHUB_TOKEN`. All git pushes in the release job (`release-*` branches and semantic-release's `vX.Y.Z` tags) use a short-lived token from the private publisher App, minted inside the `release` environment. No `adobe-bot`, PAT or `RELEASE_GITHUB_TOKEN`.
- AEM Code Sync of the release branches uses this site's AEM admin API key, `AEM_ADMIN_API_KEY` in the `release` environment (see below).
- Build/test jobs default to read-only repository access. Only publishing jobs request the write permissions needed for tags, GitHub releases and release-branch updates. Metadata helpers retain their explicit, narrower permissions.
- Stored provider/notification credentials belong in the corresponding protected environment, never a shared publishing credential exposed to branch CI.

## Explicit publication pause

The repository variable `RELEASE_ENABLED` must compare equal to `true` for normal publication. It remains false during this migration. Unset/false skips publication while ordinary tests continue. Collector CI deployment and maintenance have independent `CI_DEPLOY_ENABLED` and `MAINTENANCE_ENABLED` switches.

These switches are operational controls, not authorization boundaries. Exact ref guards and environment branch policies remain required. Keep all switches false until the appropriate reviewed path has been validated.

## Source branches and generated metadata

Releases do not commit version/changelog changes back to `main` or `1.x`. The `@semantic-release/git` plugin is removed. npm's prepare step can update package metadata in the ephemeral release workspace, but no source-branch push is made.

Release-local notes are generated in `release-notes.md`, attached to the GitHub release, and included in the artifact branches where those are published. The generated file is cleared before each CI release. GitHub Releases/npm version metadata are authoritative; the source branch's historical `CHANGELOG.md` and package version are no longer automatically maintained by a publishing account.

No publisher gets a PR-review or force-push bypass on source branches. The old `adobe-bot` review allowances are removed. Repository review requirements remain enabled for administrators as well.

## Preserved AEM delivery path and release-branch writer

The tagger-backed 2.x publication path remains:

`release-* branches → AEM Code Sync → aem.live`

Only the private GitHub App **helix-rum-release-publisher** may create, update or force-update `release-*` branches. Deletion remains blocked, and the App has no bypass on `main` or `1.x`. It has repository contents read/write only, and is installed only on helix-rum-js and helix-rum-enhancer.

The release job and the canary mint a short-lived installation token with `actions/create-github-app-token` (pinned by commit SHA). They use the App client ID from the `release` environment variable `RELEASE_APP_CLIENT_ID` and the private key from the `release` environment secret `RELEASE_APP_PRIVATE_KEY`. The token is scoped to the current repository with `contents: write` and revoked when the job ends. Checkout persists it, so `tagger.sh` pushes release branches as the App. GitHub API calls (releases, issue and PR comments) still use the job's `GITHUB_TOKEN`.

Why not `GITHUB_TOKEN`: GitHub does not honor the GitHub Actions identity in branch push allowances or ruleset bypass lists. The first canary run failed with GH006 for this reason. Ordinary workflows with `contents: write` therefore cannot write `release-*`; only jobs that can read the `release` environment's key can, and that environment only admits `main`.

Checkout persists the App token for the whole release job, so semantic-release's `vX.Y.Z` tag push also goes out as the App. As of 18 November 2026, no tag protection or tag ruleset exists in helix-rum-js or helix-rum-enhancer (the only ruleset targets exact `release-*` branches). If a tag ruleset is added, it must allow `helix-rum-release-publisher`. The delivery canary exercises only the `release-*` path; the first real release exercises the tag push.

App-token pushes of both release branches and tags trigger ordinary `push` workflows, as the old bot pushes did; on `main`, the release job's `if:` and `.releaserc.cjs` `branches` name only `main`. A push runs the workflow files of the branch it lands on, and the frozen `1.x` branch's own copies still name `1.x`. What stops a 1.x release is the branch lock and the `release` environment admitting only `main`, not `main`'s configuration. AEM Code Sync is an external integration; check delivery with the canary workflow before relying on this path.

To rotate the key: generate a new private key in the App settings, pipe it into both repositories' `release` environment secret, then delete the old key in the App settings.

## AEM admin API key

Every release runs a full AEM Code Sync of the branches it pushed and checks what aem.live serves (`release-sync.mjs`, see [RELEASE-MANIFEST.md](RELEASE-MANIFEST.md)). Code Sync needs an authenticated request, so the `release` environment has the secret `AEM_ADMIN_API_KEY`: an admin API key of the AEM site `adobe/helix-rum-js`.

- Role `develop`, the smallest role Code Sync accepts. `basic_author` is documented with `code:write`, but Code Sync refuses it (403).
- It is valid for this site only; the helix-rum-enhancer key gets 401 here.
- Only the **Publish release** step and the delivery canary get it.
- Keys last at most 365 days. The current key, id `4iEOmDSONnwl-1Z_RnwPQXfG4VOz4ZjETc_Z7kfJ5Tqb`, was created on 2 December 2026 and expires on 2 December 2027.
- `node release-sync.mjs check` runs in semantic-release's verifyConditions on every push to `main`, before anything is published. It fails the release job when the key is missing, invalid or lacks `develop`, and warns from 30 days before it expires.

To rotate, with an admin login for the site (for example the `x-auth-token` of a signed-in admin.hlx.page session):

1. Create a key and pipe its `value` straight into the secret:
   `curl -s -X POST https://admin.hlx.page/config/adobe/sites/helix-rum-js/apiKeys.json -H 'content-type: application/json' -H "x-auth-token: $TOKEN" --data '{"description":"adobe/helix-rum-js GitHub environment release: semantic-release Code Sync of release-* branches","roles":["develop"],"expiresIn":31536000}' | jq -er .value | gh secret set AEM_ADMIN_API_KEY --env release --repo adobe/helix-rum-js`
2. Run **Verify release-branch delivery**; it checks the new key and syncs its canary with it.
3. Delete the old key: `DELETE https://admin.hlx.page/config/adobe/sites/helix-rum-js/apiKeys/<id>.json`. `GET .../apiKeys.json` lists the ids.

## Validation

`npm run test-release` loads the release configuration and resolves every plugin without publishing credentials. It also verifies there is no source-commit plugin or obsolete credentialed dry-run script. The tagger-backed packages additionally run local bare-Git tests for ref names, dirty/detached worktrees, missing/unsafe artifacts, atomic failure and stale leases.

Run the normal lint/browser/Node suites and `actionlint .github/workflows/*` as well. No validation command should reintroduce a publishing token into branch tests.

## Release environment

Allow only reviewed `main`. Keep the npm trusted publisher bound to environment `release` and keep bypass-2FA npm tokens disallowed. No npm secret is required. The only GitHub credential is the publisher App key described above; the only AEM credential is the admin API key `AEM_ADMIN_API_KEY`. Existing Slack notification credentials, if used, are a separate environment-scoped integration.

### Tagger-backed publication

For the 2.x workflows, `tagger.sh` starts from the checked-out source commit and adds only explicitly listed generated files using an isolated Git index. It does not check out another branch, reset source history, borrow staged changes or modify the working tree.

- A stable version such as 2.3.4 publishes `release-2-3-4` first (`--exact`). Once aem.live serves it, `tagger.sh 2.3.4 --promote` points `release-2-3-x` and `release-2-x` at the same artifact commit (see [RELEASE-MANIFEST.md](RELEASE-MANIFEST.md)). Without `--exact`, all three refs are updated in one push, as before.
- A prerelease updates only its normalized exact branch.
- With `--push`, remote refs are updated atomically using explicit per-ref leases. A rejected or concurrently changed ref fails the whole push; there is no partial/sequential fallback.
- Without `--push`, local refs are updated transactionally for inspection. Checked-out release refs are refused.
- Earlier exact versions are left alone by a newer release. This is not a write-once guarantee: deliberately republishing the same version can still rewrite its exact branch through the publisher App.
- Normal git/npm release tags remain semantic-release's responsibility. The tagger only publishes generated branches.

### Live authentication/Code Sync smoke test

After this workflow is merged to main, manually run **Verify release-branch delivery** (`verify-release-auth.yml`). It can run while normal publication is paused, from reviewed main in the release environment.

It writes a unique `release-0-0-0-auth-<run-id>` branch containing a harmless source/run marker, runs the release job's full Code Sync of it with `AEM_ADMIN_API_KEY` (after checking the key), then verifies the bytes delivered by the corresponding `aem.live` URL with bounded retries. It does not publish npm packages, alter stable version aliases or enable any publication switch. It retains the canary branch; deleting it requires a deliberate maintainer action under the no-deletion policy.

This workflow exists on the tagger-backed 2.x mainline only.

## Frozen 1.x

`1.x` is frozen. Its branch protection has **Lock branch** enabled, which makes it read-only for everyone, administrators included. The `release` environment no longer admits `1.x`, so no run on `1.x` can use npm OIDC or the publisher App key. The last 1.x release stays as published (helix-rum-js 1.9.0, npm dist-tag `release-1.x`). Renovate only targets `main` (no `baseBranches` override).

To unfreeze, a maintainer must deliberately do all of these; skipping one leaves 1.x silently half-working:

1. Disable **Lock branch** on the `1.x` branch protection rule.
2. Add `1.x` back to the `release` environment's deployment branch policy.
3. Check that the `1.x` branch's own `.github/workflows/main.yaml` (release job `if:`) and `.releaserc.cjs` (`branches`) still admit `1.x`; they do today. Pushes to `1.x` use those copies, not `main`'s.
4. Add `1.x` to Renovate's `baseBranches` in `.renovaterc.json` (with `main`), so the branch gets dependency updates again.

## Backfilling release branches from npm

Older taggers published only some built files to the `release-*` branches, and no `release-1-x` alias existed. The collector served the gaps from jsDelivr/unpkg. **Backfill release branch from npm** (`backfill-release.yml`, manual, `main` only, `release` environment) repairs a branch from the published package:

- the tarball must match the registry's sha512 `integrity`;
- the branch must be `release-<version>`, or `release-<major>-x` for the newest `<major>.x` release;
- an existing branch only gets the built `.js` files it lacks (debug `*.map.js` builds are skipped); if any file it already serves differs from npm, nothing is pushed;
- a new branch starts from the `v<version>` tag and gets the package's built files and `package.json`;
- the push uses the publisher App token. Without the `push` input, it only prints the plan.

Exact `release-X-Y-Z` branches are write-once, so repairing one also needs a deliberate, temporary exclusion of that ref from the **Write-once exact release branches** ruleset, removed right after.
