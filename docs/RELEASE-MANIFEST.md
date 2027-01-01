# Release manifest and write-once releases

## Manifest

Every release publishes `release-manifest.json`:

```json
{
  "schema": 1,
  "package": "@adobe/helix-rum-js",
  "version": "X.Y.Z",
  "source": { "commit": "<git sha of main>" },
  "files": {
    "dist/<file>.js": { "integrity": "sha384-<base64>", "size": 1234 }
  }
}
```

- `files` lists **every `.js` file the build writes under `dist/`**, derived from the build output rather than a hand-maintained list. `integrity` uses the same format as Subresource Integrity, so it can be used directly in an `integrity` attribute.
- It's generated in `prepack`, right after the build that npm publishes, by `node release-manifest.mjs write`.
- It's attached to the GitHub release. **GitHub release immutability is enabled** for this repository, so that copy can't be changed after publication: it is the approved reference for monitors and the collector.
- It's also included in the `release-*` artifact branches (served via aem.live) and in the npm tarball.

`tagger.sh --manifest release-manifest.json` verifies, before changing any ref, that the manifest matches this version and the commit being published (`source.commit` must equal `HEAD`), that every built file is listed, and that every listed file's digest matches the bytes on disk. It then publishes exactly those files plus the manifest.

To check a served file by hand, compare the **decoded** bytes; aem.live always sends gzip:

```sh
curl -s --compressed https://release-X-Y-Z--helix-rum-js--adobe.aem.live/<path> | openssl dgst -sha384 -binary | base64
```

## Code Sync and the served-content check

AEM Code Sync starts a new branch from an existing branch's content and then applies only the pushed commit's changes. On 1 December 2026 that left helix-rum-enhancer's new `release-2-53-1` serving 2.53.0's manifest and form plugin, while `release-2-x` served 2.53.1. The collector only serves files that match the exact branch's manifest, so it would have refused every `^2` enhancer request.

So a release publishes in two steps. semantic-release's publish step first runs `tagger.sh --exact --push`, which pushes only the exact `release-X-Y-Z` branch; the aliases (`release-X-Y-x`, `release-X-x`) keep naming the previous release. Then `node release-sync.mjs release <version>`:

1. Run a full sync (`POST https://admin.hlx.page/code/adobe/helix-rum-js/<branch>/*`) of the exact branch that writes after the push's own sync job, the job that can seed the branch with another branch's files. That's the branch's job that synced the pushed commit and isn't one of the script's own.
   - If the push's job shows up within 30 seconds, the full sync starts after it has stopped.
   - Otherwise the full sync starts anyway, and the script keeps watching the branch's jobs for up to 3 minutes from the start of the step. Any job that shows up after a full sync started gets another full sync once it has stopped.
   - If the push's job never shows up, the script logs a warning: a later one could still overwrite the sync. The collector's scheduled coverage check would catch that.
   - The full sync must have synced the pushed commit, with no failed resources.
2. Fail unless aem.live, aem-fastly.live and aem-cloudflare.live, the collector's three backends, serve the exact branch's `release-manifest.json` byte for byte and every file it lists with its SHA-384 and size. This retries for about a minute while the purge reaches every edge.
3. Fail, leaving the aliases on the previous release, if the release lacks a file that loaders request through them. The list is the collector's `tools/alias-requests.json` (from its logs; read from `main`): the files listed for this package under `^<major>` and `~<major>.<minor>` must all be in the release manifest. To drop such a file, remove it from that list first, or keep serving it from the collector.
4. Only then run `tagger.sh <version> --promote`, which points the aliases at the exact branch's artifact commit, in one atomic push with leases. It refuses anything but this version's artifact commit built from `main`'s history, and never moves an alias back to an older release.
5. Sync the aliases the same way, and fail unless aem.live and aem-fastly.live serve the new manifest for them.

Until step 4, an alias names a release that aem.live already serves, so the collector never resolves `^2` to a version whose branch isn't served yet, and no CDN caches a missing or stale exact branch for it.

Code Sync doesn't purge aem-cloudflare.live: on 2 December 2026, `release-2-x` there still served the 26 November manifest after a full sync and a cache purge. A stale alias there is only a warning. The collector's Cloudflare backend then keeps resolving the alias to the release it has cached, which is still served verified.

A failure fails the release after npm and the GitHub release are published; semantic-release reports it in Slack and in a GitHub issue. Rerunning the job won't help, because the version is already released.

- **Failed before step 4** (the exact branch wasn't served in time, or a requested file is missing): the aliases still name the previous release, which the collector keeps serving. Once aem.live serves the exact branch, run **Promote a published release** (`promote-release.yml`, manual, `main` only, `release` environment) with the version. It runs steps 1 to 5 with the manifest from the exact branch; it's safe to run again.
- **Failed after step 4** (an alias wasn't served in time): run the same workflow, or a full sync of the branch it names (`AEM_ADMIN_API_KEY=... node release-sync.mjs sync <branch>`, or the `POST` above with an admin login).

Then check with the collector's `npm run verify-package-coverage`.

## Write-once exact releases

A repository ruleset, **Write-once exact release branches**, covers `refs/heads/release-[0-9]*-[0-9]*-[0-9]*`, which is every exact version and prerelease branch. It blocks updates, force pushes and deletion, with **no bypass actors**, administrators included. Creating a new exact branch is still allowed for the publisher App, through the classic `release-*` protection. Alias branches such as `release-2-x` and `release-2-17-x` aren't matched and keep moving to the newest release.

`tagger.sh` also refuses to publish when the exact branch already exists. semantic-release runs `tagger.sh <version> --check` in its **verifyRelease** step, before npm or GitHub publish anything, so an existing exact branch stops the whole release instead of failing after npm has already published.

Branch names replace every non-alphanumeric character with `-`, so `tagger.sh` only accepts versions for which that is reversible: no build metadata (`+...`) and no `-` inside prerelease identifiers (`2.4.0-rc.1` is fine, `2.4.0-rc-1` is rejected). Every version published so far meets this.
