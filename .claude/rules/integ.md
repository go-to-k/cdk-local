# Integration tests: creating, running, cleaning up

Moved from AGENTS.md (Workflow rules); Claude Code loads this file at
session start, Codex reads it when `rules-preload-gate` names it.

- **Creating a NEW integ fixture**: use `/create-integ <name>`. It scaffolds
  the fixture, has you fill in the stack + assertions, and RUNS it via
  `/run-integ`. **A NEW command factory — a new
  `src/cli/commands/local-<verb>.ts` declaring a `createLocal*Command` — is
  brand-new behavior with no existing fixture, so it MUST ship its own.** That
  does not apply to a new non-factory helper module under
  `src/cli/commands/`, nor to a new flag on an EXISTING command (extend that
  command's fixture instead). Nothing enforces it. Details:
  [.agents/skills/create-integ/SKILL.md](.agents/skills/create-integ/SKILL.md).

- **When running integration tests**: use `/run-integ <test-name>`. Never
  bypass it by shelling into the fixture's `verify.sh` — the skill encodes
  Docker pre-flight + verify.sh + the post-run Docker sweep + the AWS orphan
  sweep (`tests/integration/_lib/aws-orphan-sweep.sh`, run for EVERY fixture)
  in one block.
  Skipping any step risks setting the `integ` marker on incomplete
  verification. `integ-gate.sh` blocks `gh pr merge` / `git merge` when
  `src/**` or `tests/integration/**` is touched and the marker is stale — the
  one mechanical merge condition that is not a CI check, and it clears the hook
  criterion because those AWS-deploying fixtures leak into the maintainer's
  account. `integ` runs on markgate's `hash: diff` mode, so merging an updated
  `main` that moved an in-scope file this branch did not touch no longer forces
  a Docker re-run, while your own in-scope changes (and the 14d TTL) still
  stale it. Set the marker from the PR's own worktree on the PR branch — on a
  clean `main` the empty delta makes markgate refuse rather than silently pass.
  Details: [.claude/rules/hooks.md](.claude/rules/hooks.md).

- **After running integration tests**: verify no leftover Docker containers /
  networks remain (`docker ps -a --filter name=cdkl-`,
  `docker network ls --filter name=cdkl-task-` / `cdkl-svc-`), and run the AWS
  orphan sweep for EVERY fixture, requiring exit 0:

  ```bash
  bash tests/integration/_lib/aws-orphan-sweep.sh <test-name>; rc=$?
  ```

  **Run it for EVERY fixture, never behind a `*-from-cfn*` glob** — such a
  glob has missed resource-owning fixtures twice. The script derives ownership
  itself and makes no AWS call for a fixture owning nothing, so it is safe
  unconditionally. Exit codes: 0 clean / 1 usage or internal / 2 orphan / 3
  indeterminate (it could not look — NOT clean) / 4 report-only. On a find it
  prints a remediation plan; run what it printed, which uses
  `aws cloudformation delete-stack` and never `cdk destroy` (that needs
  `--app` context and exits 0 SILENTLY on a name the app never synthesized).
  Leaving orphans after an integ run is never acceptable (#601).

- **Every account-global name an AWS-deploying fixture owns is
  lane-unique** (issue #582). `tests/integration/_lib/stack-name.sh` is
  the single place the suffix is derived — 8 hex of the SHA-256 of the
  worktree root, exported as `INTEG_STACK_SUFFIX` — and
  `tests/integration/_lib/stack-name.ts` is the only place the CDK app
  READS it, so `cdk deploy "${STACK}"` and what `bin/app.ts` synthesizes
  agree. A fixture builds its names through `integ_stack_name` /
  `integ_scoped_name` (shell) or `integStackName` / `integScopedName`
  (app); with the variable unset — a bare `cdk synth` by hand — the
  un-suffixed name comes back, so nothing outside `verify.sh` changes. It
  covers stack names, SSM parameter paths and the multi-stack fixture's
  CloudFormation EXPORT name, all unique per account+region. Without it, two
  lanes running the same fixture deploy, read and destroy THE SAME stack, and a
  colliding run can report GREEN having asserted against a peer's resources.
  Fenced by `tests/integration/_lib/stack-name.test.sh`. **Host-global names
  are NOT covered** — the fixtures hard-code TCP ports and some `kill -9`
  whoever holds one (issue #591), so two lanes running a `local-start-*` serve
  fixture still break each other.
