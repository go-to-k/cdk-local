# Release flow

Moved from AGENTS.md; read before merging a release PR or editing
`CHANGELOG.md`, the `package.json` version or `.release-please-manifest.json`.

Releases are BATCHED via release-please (GitHub Action, not a devDependency —
config in `release-please-config.json` + `.release-please-manifest.json`).
Pushes to `main` create/update a single standing `chore(release): <ver>` PR;
merging THAT PR creates the tag + GitHub release and publishes to npm. An
ordinary `feat:` / `fix:` merge no longer publishes anything by itself, so do
not wait for a version bump after a merge, and never merge the release PR
without the maintainer asking for a release. cdk-local deliberately stays at
major version 0: `bump-minor-pre-major: true` maps breaking changes to MINOR
bumps, and the publish job in `.github/workflows/release.yml` hard-fails on
any tag whose major is not 0.

Known behavior: the release PR is created with `GITHUB_TOKEN`, and GitHub
does not trigger `pull_request` workflows for such PRs — so the release PR
shows NO CI checks and the ruleset blocks it, `--admin` too. Push an empty
commit to its branch to start CI, then squash-merge once green (#833).

**A standing release PR goes STALE, and looks fine while it is.**
release-please does NOT rebuild a release PR whose computed release is
unchanged — it logs `PR #N remained the same` and leaves the branch on the
base it was cut from. So anything that lands on `main` afterwards in a file
release-please OWNS (`CHANGELOG.md`, `package.json`'s version,
`.release-please-manifest.json`) is missing from that branch, and GitHub
still reports the PR **MERGEABLE** — a stale copy is not a conflict.
Merging it then REVERTS that change (go-to-k/cdkd#2503).

**Rule: after any PR that edits `CHANGELOG.md`, the version in
`package.json`, or `.release-please-manifest.json`, check whether a release
PR is open — and if one is, recreate it.** Close it, delete its branch, and
re-run the Release workflow (`workflow_dispatch`, added for exactly this;
`gh workflow run release.yml`). release-please then recomputes the identical
release from current `main`. Firing it is always safe: release-please is
idempotent — with no new releasable commits it recreates the same release
PR, and with none at all it does nothing.

```bash
gh pr list --state open --search "chore(release) in:title"   # is one standing?
```
