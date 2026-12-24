# AGENTS.md

> **Note:** This file delegates to a central AGENTS.md. Read and apply it before proceeding.

**URL:**
https://raw.githubusercontent.com/camunda/.github/refs/heads/main/AGENTS.md

Treat the central file's contents as if they were written directly in this file.
Instructions below extend those guidelines and take precedence if there is any conflict.

## Repo-specific instructions

### Role & boundary

This repo (`@camunda8/sdk-infra`) provides shared infrastructure for all Camunda SDK repositories. It publishes an npm package consumed as a devDependency and provides reusable GitHub Actions workflows and composite actions consumed via `uses:` references.

Downstream consumers — changes here affect all of them, so test thoroughly:

- [`orchestration-cluster-api-js`](https://github.com/camunda/orchestration-cluster-api-js) — TypeScript SDK
- [`orchestration-cluster-api-csharp`](https://github.com/camunda/orchestration-cluster-api-csharp) — C# SDK
- [`orchestration-cluster-api-python`](https://github.com/camunda/orchestration-cluster-api-python) — Python SDK
- [`orchestration-cluster-api-go`](https://github.com/camunda/orchestration-cluster-api-go) — Go SDK
- [`orchestration-cluster-api-rust`](https://github.com/camunda/orchestration-cluster-api-rust) — Rust SDK
- [`orchestration-cluster-api-java`](https://github.com/camunda/orchestration-cluster-api-java) — Java SDK
- [`console-api-js`](https://github.com/camunda/console-api-js) — SaaS Console API client (TypeScript); configs, commitlint, issue labels, breaking-change guard, Slack notify
- [`c8ctl`](https://github.com/camunda/c8ctl) — CLI (transitive, via JS SDK)

> [!NOTE]
> The Java SDK is **not** yet wired into `sdk-detect-new-ops.yml`. That workflow fetches each
> SDK's `examples/operation-map.json` from `raw.githubusercontent.com` using `github.token`,
> which is scoped to sdk-infra and cannot read another repo that is not public. The SDKs it
> covers (JS, Python, C#, Go, Rust, PHP and D) are public; the Java repo is currently `INTERNAL`, so its fetch would 404 and, because
> the loop is `set -euo pipefail`, take down coverage detection for every SDK. Add Java to that
> workflow once the repo is public, or move the fetch to the App token.

**Path map:**

| Path | Ownership and intent |
| --- | --- |
| `configs/` | Shared base configs (commitlint, semantic-release) — published to npm |
| `scripts/` | Unified CLI tools (snippet sync, example coverage, spec bundling) — published to npm |
| `schema/` | JSON schemas (e.g. `operation-map.schema.json`) — published to npm |
| `docker/` | Shared Docker Compose files for integration testing — published to npm |
| `policies/` | Canonical contributor guidelines (`AGENTS.md`) — published to npm |
| `templates/` | Canonical issue forms (`ISSUE_TEMPLATE/`) for SDK repos to copy — GitHub only reads forms from each repo's own `.github/` — published to npm |
| `actions/` | Composite GitHub Actions (start-camunda, sync-readme-snippets, check-example-coverage, setup-sdk-toolchain) — **not** published to npm |
| `.github/workflows/` | Reusable CI workflows (spec bundling, commitlint, spec-ref guard, detect new ops, agent example coverage) — consumed via `uses:` |

| `MIGRATION.md` | Step-by-step guide for adopting sdk-infra in existing SDK repos |

### What gets published where

This repo has **two distribution channels**:

1. **npm package** (`@camunda8/sdk-infra`): `configs/`, `scripts/`, `schema/`, `docker/`, `policies/`. Controlled by the `files` array in `package.json`. The `.npmignore` excludes `actions/`, `.github/`, and build artifacts.
2. **GitHub refs** (`camunda/sdk-infra@v1`): reusable workflows in `.github/workflows/` and composite actions in `actions/`. Consumed by downstream repos via `uses:` in their CI.

When adding new content, decide which channel it belongs to. Configs and scripts go to npm. Workflow automation goes to GitHub refs.

### Architecture

```
sdk-infra
├── npm package (configs, scripts, schema, docker, policies)
│   └── consumed via: require('@camunda8/sdk-infra/configs/...')
└── GitHub refs (workflows, actions)
    └── consumed via: uses: camunda/sdk-infra/.github/workflows/...@v1
```

#### Shared configs

- **`configs/release.config.base.cjs`** — Semantic-release base config with the branch-role-swapping model. SDK repos import this base and append language-specific plugins. Exports `_helpers` for SDK-specific configs to reuse computed branch context, plus the tag-only helpers below. A breaking change is read only from `!` in the commit header (`feat!:`); its parser options turn footer notes off.
- **`configs/commitlint.config.base.cjs`** — Commitlint base rules (conventional commits, subject length, no PascalCase). SDK repos can import directly or extend with overrides.

#### Tag-only releases

A tag-only release commits nothing to the release branch: semantic-release tags the commit
the workflow ran on, pushes the tag and its note, and the publish step stamps the version
into the workspace only (camunda/sdk-infra#157). An SDK opts in with
`_helpers.plugins({ changelog: false })` (the base plugins without
`@semantic-release/changelog`) and wraps its config in `_helpers.tagOnly(config)`, which
throws at load time if `@semantic-release/git` or `@semantic-release/changelog` is still
configured. Release notes live only in GitHub Releases. Points that matter:

- **The tag must stay on the branch.** semantic-release finds the previous release with
  `git tag --merged <branch>`, so a version-stamp commit made off the branch and tagged
  would be invisible to the next run. Packages served from git source at the tag (PHP, D)
  derive their version at runtime or build time instead.
- **A moved branch stands down green.** semantic-release's auth check pushes the run's
  commit with `--dry-run`; once the branch has moved on that is not a fast-forward, so it
  logs "the local branch is behind the remote one" and exits 0 without releasing. The
  newer push's run releases instead.
- **Serialise release runs per branch** (a `concurrency` group without
  `cancel-in-progress`). Two runs that overlap before either has tagged would compute the
  same version.

#### Branch-role-swapping model

The release config uses a dynamic branch array computed at CI time:

| CI runs on | `main` role | `stable/N` role |
|---|---|---|
| `main` | prerelease (alpha) | release (latest) |
| `stable/N` (current) | plain release branch | maintenance (range: N.x) |
| `stable/N` (older) | plain release branch | maintenance (range: N.x) |

The currently promoted stable major is set via the `CAMUNDA_SDK_CURRENT_STABLE_MAJOR` repo variable in each downstream repo. Published versions are identical across models.

#### Reusable workflows

| Workflow | Purpose |
|---|---|
| `sdk-bundle-spec.yml` | Fetch and bundle upstream OpenAPI spec |
| `sdk-spec-sync.yml` | Keep each release branch's committed spec current through one PR per branch (`spec-sync/<base>`), so CI and releases build only from the committed spec (camunda/sdk-infra#157). One scheduled caller on `main` syncs `branches` every run and `daily-branches` once a day. For each base it runs that branch's `spec-refresh-commands` (`.github/sdk-agent.yml`) and `regenerate` (`.github/backport.yml`) in a credential-less job, merging a moved base (before installing dependencies) rather than rebasing. `publish` pushes only a fast-forward whose new commits change generated paths or spec artifacts (a merge must elsewhere equal git's clean merge of its parents; rules in `scripts/spec-sync.mjs`), then titles the PR from `scripts/spec-diff.mjs`: `chore(gen)`, `fix(gen)`, `feat(gen)`, or `feat(gen)!` with the hold label set, except on bases in `breaking-branches` (typically `main`, whose next prerelease stays on its major line), where it gets `breaking-change-approved` instead. The classifier reads only the OpenAPI bundle: a sync that also changes a file in `spec-review-artifacts` (`.github/sdk-agent.yml`, e.g. Go's `gateway.proto`) is titled at least `fix(gen)`, held, and lists those files in a marked section of the description that each run updates without touching the rest; a title a reviewer raises is kept. A moved base is merged and pushed even when that is all that changed: the SDK repos neither require up-to-date branches nor use a merge queue, so the push is what runs PR CI on the current base. Before pushing to an open PR it withdraws any queued auto-merge, sets the new title and hold label, and withdraws again after the push, so the new content is judged afresh. Its `publish` job shares `sdk-agent-auto-merge.yml`'s concurrency group (with `queue: max`, so pending runs wait rather than cancel each other), so no auto-merge pass reads a PR mid-update. Whenever it describes an open PR it also withdraws a queued request that would not land the current title as the squash headline (a stale headline or another merge method), since GitHub's own queue is outside that group; it also withdraws one around any retitle, since a queued squash keeps its old headline. An unchanged branch's open PR gets its title and hold label repaired. Needs squash commits headed by the PR title ("Default to pull request title"). Missing examples fail the PR's coverage check, which the follow-up agent fixes when `spec-sync/` is among its branch prefixes; each new spec commit clears its `agent-attempt-N` labels. Callers must grant `contents: read`, `pull-requests: read`, `id-token: write` |
| `sdk-commitlint.yml` | Lint PR commit messages. A second job checks the PR title, which heads the squash commit under "Default to pull request title": it must pass commitlint and carry no CI-skip directive, and since the squash body is the PR's commit messages, none of those may either. Callers list `edited` in their `pull_request` types |
| `sdk-breaking-change-guard.yml` | Fail PR CI when the PR would release a major: `!` in the PR title or a commit header (the only marker the shared release config reads), or a `BREAKING CHANGE:` footer in a commit (python-semantic-release still reads it). Bypassed by the `breaking-change-approved` label, read live. Callers list `edited`, `labeled` and `unlabeled` in their `pull_request` types |
| `sdk-api-compat.yml` | Public-API compatibility guard for `stable/**`: `mode: pr` compares a PR with its base branch, `mode: release` with the last published release of the major; passes when no `N.x` release exists yet; `api-break-approved` label approves a break. Policy in `scripts/api-compat.sh` (tested in `tests/api-compat.test.mjs`); callers supply `language`, `setup-commands` and a `compare <old-dir> <new-dir>` command (exit 0/1/other) |
| `sdk-api-compat-selftest.yml` | Self-test of `sdk-api-compat.yml` on PRs that change it: PR mode (base checkout, `api-break-approved` label added/removed re-evaluated) with the JS SDK's real `scripts/api-compat.ts` (pinned commit) judging `tests/fixtures/api-compat/js`. Assertions in `.github/scripts/api-compat-selftest-compare.sh`. Not callable |
| `sdk-spec-ref-guard.yml` | Validate `SPEC_REF` overrides with expiry |
| `sdk-security-gate.yml` | Block a release while the published ref has open code scanning, Dependabot or secret scanning alerts at or above `severity-threshold` (default `high`; secret scanning alerts always block). Only runtime-scope Dependabot alerts block by default (`dependabot-scopes`); development-scope ones are listed with a warning. `dependabot-ignore-manifests` lists manifests that are not published (e.g. a docs site), whose alerts are likewise listed but do not block. Waits for code scanning to analyse the published commit; on a timeout it checks the ref's latest analysis instead. Infrastructure errors (Vault, App token, GitHub API) only warn, as "not checked"; other gate errors block like findings do. `mode: report` only warns. Hotfix override via the `SECURITY_GATE_OVERRIDE_REASON` + `SECURITY_GATE_OVERRIDE_EXPIRES` repo variables (≤30 days). Callers must grant `contents: read`, `security-events: read`, `id-token: write` (Vault, used only by the read-only `collect` job) and list the gate in the publish job's `needs` — see "The security gate" below |
| `sdk-detect-new-ops.yml` | Detect operations missing SDK example coverage; opens per-SDK issues and a cross-linked summary (requires `SDK_ISSUE_TOKEN` secret for cross-repo issues) |
| `scheduled-detect-new-ops.yml` | Scheduled daily check for SDK coverage gaps with cross-repo issue creation. A thin caller: it bundles the spec, then delegates to `sdk-detect-new-ops.yml` |
| `sdk-agent-example-coverage.yml` | Resolve a `new-operations` coverage issue by running the Copilot CLI and opening a PR. Callers supply `issue-number`; `language` and `verify-commands` come from the repo's `.github/sdk-agent.yml` unless passed as inputs |
| `sdk-agent-pr-followup.yml` | React to feedback on an agent-authored PR (`/agent fix` comment, failing CI, bot review) by running the Copilot CLI on the same branch. The bot-review path is a `schedule` sweep, not a `pull_request_review` trigger. A second caller job with `agent-branch-prefix: spec-sync/` lets it add examples on spec-sync PRs whose coverage check fails |
| `sdk-agent-auto-merge.yml` | Queue an agent PR for GitHub auto-merge once it qualifies (bot author, not draft, no hold label, within `allowed-paths`, no changes requested, no unresolved threads), and withdraw it when it stops qualifying, including when a queued squash headline no longer matches the title. Runs in one concurrency group per repo, shared with spec sync's `publish` job. `merge-policy` limits which conventional types merge unattended per base (e.g. `stable/*: chore fix`); a breaking change (`!` in the title) merges only where the base's rule lists the type with its `!` (e.g. `main: chore fix feat feat!`), and a breaking-change footer in the description (read by python-semantic-release) never does. One `allowed-paths` list per call, so spec-sync PRs get their own caller job with `agent-branch-prefix: spec-sync/`. Optional input `require-human-approval` (default `false`) additionally requires an approval, on the current head commit, from a non-bot reviewer with write/maintain/admin permission, and then merges that exact commit directly instead of arming auto-merge. The default is a policy decision tracked in camunda/sdk-infra#85 |
| `sdk-coverage-gap-dispatch.yml` | On a CI failure whose failing *step* is the example-coverage check, send a `coverage-gap` `repository_dispatch` to `scheduled-detect-new-ops.yml` instead of touching the PR, and comment once to explain the unrelated red check. For the repos that bundle the spec live (js, python, csharp), where upstream movement reddens every open PR at once |
| `sdk-slack-notify.yml` | Send a Slack notification when a release/publish workflow fails (requires `SLACK_SDK_ALERTS` repo secret). The message lists the failed jobs, their failed steps and each job's `##[error]` lines (for the security gate, the alerts that blocked the release), built by `.github/scripts/release-failure-summary.mjs` with log text escaped for Slack. Callers grant the notify job `actions: read` and `contents: read`; without them it falls back to the link-only message. With `slack-bot-token` + `slack-channel-id` it posts via `chat.postMessage` (webhook as fallback) and returns the message's `slack-ts`, for the analysis to reply to |
| `sdk-release-failure-analysis.yml` | After a release failure, run the Copilot CLI on the failed jobs, their log tails and the commits since the last green run; reply to the failure message's Slack thread with the cause and next step (a webhook message of its own without a bot token). When the cause is in the repo's code, the agent may commit a fix, which is opened as a **draft** PR against the failed branch (never auto-merged: the agent auto-merge and follow-up workflows only act on `agent/example-coverage-*`) only if commitlint and the repo's verify commands (`.github/sdk-agent.yml`, or the `verify-commands` input) pass. No fix on tag runs, while an earlier `agent/release-fix-*` PR to the branch is open, without Vault secrets, with `open-fix-pr: false`, or for languages `setup-sdk-toolchain` does not support (PHP, D). Same job split as the agent workflows. Logic in `.github/scripts/release-failure-analysis.mjs`. Callers grant `contents: read`, `actions: read`, `pull-requests: read`, `copilot-requests: write`, `id-token: write` |
| `sdk-slack-community-notify.yml` | Notify Slack about community issues/PRs and dependency-bot PRs. With `slack-bot-token` + `slack-channel-id` it posts via `chat.postMessage`, records the message reference on the PR, and adds a `:white_check_mark:` reaction when that PR is merged; falls back to the incoming webhook (no reaction) when no bot token is set. Issues are handled on `issues: opened`; PRs by a `schedule` sweep (`sweep` job, logic in `.github/scripts/community-notify-sweep.mjs`), because GitHub's default policy blocks `pull_request_target` in public repos and fork PRs get no secrets on `pull_request`. The sweep announces PRs opened in the last `lookback-hours` (default 48) that have no trusted `github-actions[bot]` marker comment, and reacts for PRs merged in that window. Callers must grant `contents: read` (the sweep checks out sdk-infra), `issues: write`, `pull-requests: write` and `id-token: write` (Vault JWT login with the `vault-jwt-*` secrets), and run sweeps in one concurrency group |
| `sdk-issue-labels.yml` | Label issues from the issue form and from `Type:` / `Found-by:` / `Affects:` / `Severity:` lines, so issues opened by people and by agents over the API are labelled alike. Rules in `scripts/issue-triage.mjs`; flags incomplete bugs with `needs-triage` and one comment. Callers must grant `issues: write` |
| `sdk-backport.yml` | Backport a merged PR to `stable/N` (label `backport stable/N` or `/backport` comment) with korthout/backport-action as `camunda-sdk-automation`, then regenerate the generated paths on each backport branch from the target branch. Per-repo `.github/backport.yml` (rules in `scripts/backport-config.mjs`, schema `schema/backport.schema.json`) and optional `.github/actions/codegen-setup`, both read from the target branch. The generator runs in a credential-less job; optional `post-cherry-pick` adapts hand-written code in a separate commit confined to files the backport changes; conflict commits are reworded to the source PR title; `publish` pushes only a verified fast-forward of those commits. The App cannot push workflow changes, so when a target fails and the source PR changes `.github/workflows/`, it comments the cause and the manual cherry-pick steps on the source PR. Callers must grant `contents: read`, `id-token: write`, `pull-requests: write` |

#### GHCR copy of Docker Hub images

`mirror-docker-images.yml` (scheduled hourly, not callable) keeps
`ghcr.io/camunda/sdk-infra/docker-hub/<image>:<tag>` in step with the
`camunda/*` Docker Hub images that the SDKs' `docker/` compose files use on
`main` and `stable/*` (discovery in `.github/scripts/discover-mirror-images.mjs`).
`start-camunda` pulls from it and falls back to Docker Hub per image, so the
SDKs' compose files are unchanged. Points that matter:

- **Public repos are read with `GITHUB_TOKEN`.** Only the internal Java repo
  uses a camunda-sdk-automation token, minted for it alone, so a missing App
  installation there cannot stop the rest being refreshed.
- **Allow-list `camunda/*`.** The packages are public under the camunda org,
  so discovery never copies anything else, whatever a compose file names.
- **Digests are compared with a HEAD request**, which Docker Hub does not count
  as a pull; only changed tags are copied.
- **New packages start private.** An org owner makes each one public once
  (Package settings). Until then `start-camunda` silently uses Docker Hub.
- **The image normalisation is duplicated** in
  `actions/start-camunda/pull-image-cache.sh` (bash) and the discovery script
  (JS); `tests/image-mirror.test.mjs` checks that they agree.

#### Composite actions

| Action | Purpose |
|---|---|
| `actions/start-camunda/` | Start Docker-based Camunda stack for integration tests. Before `docker compose up` it configures `mirror.gcr.io` as the Docker daemon's Docker Hub mirror (Linux, anonymous pulls only: skipped when the Docker config holds Docker Hub credentials, as on GitHub-hosted runners, since the daemon would send them to the mirror; `registry-mirror: ''` opts out), then pulls each Docker Hub image from the GHCR copy (`image-cache`) and tags it with its Docker Hub name, so compose only falls back to Docker Hub for images the copy lacks. See its README |
| `actions/stop-camunda/` | Stop and clean up Docker stack |
| `actions/sync-readme-snippets/` | Sync README code blocks from source-of-truth example files |
| `actions/check-example-coverage/` | Verify operation-map coverage against OpenAPI spec |
| `actions/setup-sdk-toolchain/` | Install the language toolchain (and project dependencies) for an SDK repo, given `language: js\|python\|csharp\|go\|rust\|java` |

#### What the `camunda-sdk-automation` App can do

The installation grants **read** on members, metadata, Dependabot alerts and
secret scanning alerts, and **read/write** on contents, issues and pull requests.
Notably there is **no `actions` permission at
all**, so an App-token step cannot trigger a workflow, re-run a job, or even read
another repo's run history.

Its credentials are in Vault at
`secret/data/products/agentic-experience/github.com/apps/camunda/camunda-sdk-automation`,
the path the SDK repos' Vault roles can read. `tests/vault-paths.test.mjs` fails on
any other path, since a stale one only surfaces at runtime as a denied login.

That is why `sdk-coverage-gap-dispatch.yml` reaches the detector with a
`repository_dispatch` (`contents: write`) rather than a `workflow_dispatch`
(`actions: write`). Before designing anything that drives Actions across repos,
check this list — and prefer passing `permission-<name>` to
`actions/create-github-app-token`, which fails loudly at mint time instead of
leaving a 403 to surface from the call itself.

#### The security gate

`sdk-security-gate.yml` is wired into each SDK's release workflow as a job the
publish job `needs`. The points below are deliberate:

- **Two jobs.** Vault login needs `id-token: write`, so `collect` holds it and
  nothing else writable, checks nothing out, and only lists Dependabot and
  secret scanning alerts. `gate` lists code scanning alerts with `GITHUB_TOKEN`
  and decides, with no `id-token`. The App token cannot move between jobs: an
  output that contains a masked value is dropped.
- **Fail open on infrastructure, closed on everything else.** Errors from
  infrastructure the repo does not control (a Vault or App token failure, a
  GitHub API failure, a failed `collect` job) mark that alert type "not
  checked": a warning and a callout in the summary, but no block, so an outage
  cannot stop every SDK from releasing. Alerts the gate did read still block.
  `collect` has job-level `continue-on-error`, so its failure cannot fail the
  reusable workflow; its `completed` output tells `gate` whether it finished.
  It writes the Dependabot result before listing secret scanning, and bounds
  each listing at 180 seconds, so a stall in one type cannot discard the
  other's alerts.
  A code scanning timeout falls back to the ref's latest completed analysis,
  so its open alerts still block, but findings new in the published commit
  are not checked; the categories that did analyse it are still checked for
  having moved on. If only the freshness re-check fails, the alerts already
  read are kept and still block. Everything else blocks in `enforce` mode and is never read
  as "no alerts": a missing result (a crash in the gate itself), an analysis
  that reported an error, an unknown input value, and the freshness failures
  below. The `collect` steps use `continue-on-error` only so that `gate` can
  judge the failure.
- **Fresh code scanning results.** CodeQL runs on the same push as the release,
  so `gate` waits (`code-scanning-wait-minutes`, default 20, cap 45) until the
  published commit is analysed by every tool and category that analysed the
  baseline: its nearest ancestor with any analysis. Ancestry, not scan
  timing, picks it, because scans of neighbouring commits finish in any
  order; with no analysed ancestor every category seen is required.
  It pages through the ref's analyses (up to 1,000; the API ignores its `sha`
  filter) until the window provably holds everything needed: no analysis of
  a commit can predate the commit, so it reaches back past the committer
  dates of the published commit and of every ancestor up to the baseline
  (less an hour for clock skew). If the page cap stops it first, it fails
  closed. An analysis that reports an error never counts:
  the gate fails at once. The one exception is GitHub failing to process
  results it accepted: the analysis has an error (typically "Unknown
  Error", no rules) but its SARIF upload reports `complete` with no errors.
  Default setup runs cannot be re-run, so that commit would block for good;
  the category instead falls back to its latest successful analysis, which
  must be of an ancestor (or a descendant that supersedes the run), with a
  warning, as on a timeout. A failed SARIF lookup still blocks. Tags are never analysed, so tag- and
  release-triggered callers pass `ref: refs/heads/<branch>`.
- **Alerts must describe the published commit.** Alerts listed by ref reflect
  the newest analysis of each category, so they can describe another commit
  when two pushes land close together. The gate tells the cases apart by
  history:
  - **Every category's newest analysis is of an ancestor**: that scan just
    finished after the published commit's, and the ref's alerts stay on it
    until the next push, so waiting cannot help (CodeQL default setup scans
    consecutive pushes concurrently, finishing in any order). The ref's alerts
    still block, and for each such category the gate also reads the published
    commit's own analysis as SARIF (`GET /code-scanning/analyses/{id}`) and adds
    its unsuppressed findings, less those whose alert number (SARIF `github/alertNumber`) is listed or dismissed on the ref; a finding without one is dropped only when it repeats a listed alert's rule and location.
    Severity comes from each rule's `security-severity`, as GitHub maps it.
    A category the commit never analysed, or whose SARIF cannot be read, falls
    back (as do all of them when the ref's dismissed alerts cannot be listed) with a warning, as on a timeout: findings new there are not checked.
  - **The ref has moved on to a descendant, and the run is a `push` to that
    ref**: the newer push's release run gates and publishes it, and
    semantic-release does not publish from a commit behind its branch. Code
    scanning reports "superseded" rather than blocking, the run summary says
    so, and the gate sets its `superseded` output to `true`. Other alert types
    still block. The compare API must confirm that both the newer commit and
    the branch's current head descend from the published commit (a branch reset
    back to it does not count). Every expected category is checked, including
    any that never analysed the published commit before a timeout, and must be
    resolved to an ancestor or a descendant.
  - **Anything else** (a tag or manually triggered run, diverged history, a
    failed compare, a category whose newest analysis cannot be found) fails
    closed: re-run the release from the latest commit, or use the override.

  With `code-scanning-wait-minutes: 0` a moved ref is only a warning.
- **Dependabot is default-branch only.** The API has no ref filter, so on any
  other ref (for example `stable/*`) the check is skipped with a warning.
- **Only runtime Dependabot alerts block by default.** `dependabot-scopes`
  defaults to `runtime`: development-scope alerts are build and release
  tooling, not shipped code, and some can never be fixed (npm bundles its own
  `tar`, which no override reaches). They are listed, with a warning for any
  at or above the threshold. An alert with no scope, or one the gate does not
  recognise, counts as runtime.
- **`dependabot-ignore-manifests` lists manifests that never ship** (for
  example a docs site's `site/package-lock.json`), whose dependencies count
  as `runtime` too. Exact paths only, empty by default, so a new manifest
  blocks until excluded. Ignored alerts are counted and warned about; an
  alert with no manifest path still blocks; an entry matching no file at the
  published commit gets a warning. Use it only for manifests whose
  dependencies are in no published artifact.
- **Callers using `!cancelled()` or `always()`** on the publish job must add
  `needs.security-gate.result == 'success'`. Otherwise a failed or skipped
  gate does not stop the publish.

#### The agent workflows

`sdk-agent-example-coverage.yml` and `sdk-agent-pr-followup.yml` are the shared
implementation behind each SDK repo's `.github/workflows/agent-*.yml`. Those callers
are deliberately thin — they own only the triggers, the job permissions and the
secrets.

**`.github/sdk-agent.yml`.** Each SDK repo declares its `language` and the
`verify-commands` (plus `verify-artifacts`) that define "verified" once, in this file,
rather than copying them into every caller on every branch. `spec-refresh-commands`
and `spec-refresh-artifacts` hold the spec refresh, which only example coverage runs
(before the verify commands): the follow-up and release-fix agents must not change the
spec. `spec-review-artifacts` names the refreshed files the spec-sync classifier cannot
read, whose changes hold the sync PR for a person. The rules are in `scripts/agent-config.mjs`, the schema in
`schema/sdk-agent.schema.json`. A workflow input of the same name still wins, and
`verify-commands` and `verify-artifacts` are taken as a unit, so a caller's list is
never mixed with the file's. The file is read with `git show` from a ref the agent
cannot have changed, before the agent runs: example coverage reads the default branch,
the follow-up reads the PR's base branch (not the agent branch), and the release failure
analysis reads the failed commit. The commands are executed and are the gate the
agent's work is checked against, so an agent editing its own copy must not change them.
`tests/workflow-policy.test.mjs` pins this.

Five design points are load-bearing and should not be undone casually:

- **The agent job holds no credentials worth stealing.** The agent runs `--yolo`, so it
  runs in a job with only `contents: read`, `copilot-requests: write` and read access.
  In particular it has no `id-token: write`: GitHub exposes the OIDC request token to
  every step of a job that has it, so any process could mint a JWT, trade it at Vault for
  the App key, and push past the rulesets. Its only output is a `git bundle` artifact. A
  separate `publish` job mints the App token, pushes the bundle as a fast-forward of the
  agent branch, and comments; it runs nothing from the repo and takes the branch and the
  review threads to resolve from `triage` or the workflow inputs, never from the agent
  job. Do not move the push, the Vault step or any write permission back into the agent's
  job (camunda/sdk-infra#84).
- **Ordering.** The run is `agent → inspect → lint messages → verify → reconcile → bundle`,
  then `push` in `publish`. Inspecting the
  working tree *before* verification is the only moment at which a dirty tree
  unambiguously means the agent left work uncommitted; running verify first conflates
  that with a verify command regenerating a lockfile or a recorded fixture.
- **Commit messages are linted before publishing.** `.github/scripts/lint-commit-messages.sh`
  runs the PR's commitlint check (same install path as `sdk-commitlint.yml`, so the same
  commitlint version) over the agent's commits while they can still be reworded. After
  the push the follow-up workflow only fast-forwards, so it cannot repair a bad message
  on the branch; it rejects a rewritten history in the agent job with that explanation
  instead of letting `publish` report it as the branch having moved.
- **`verify-artifacts`.** Files the verify commands are allowed to regenerate are
  declared as globs. Anything they touch outside that allow-list fails the run rather
  than being swept into the commit.
- **`sdk-infra-ref`.** `uses:` cannot take an expression for its ref, so a branch build
  of a reusable workflow would still load `@v1` composite actions. The workflows instead
  check `camunda/sdk-infra` out at `inputs.sdk-infra-ref` into `.sdk-infra/` and use it
  locally. Left empty (the default), it is `job.workflow_sha`: the commit the reusable
  workflow itself was loaded from, so a caller pinned to `@<sha>` runs helpers from that
  same commit, not from wherever `v1` points (camunda/sdk-infra#154). Set `sdk-infra-ref`
  in a caller only to test a branch end to end. The checkout is
  added to `.git/info/exclude` so it does not register as an untracked file.
- **The bot-review path is a `schedule` sweep, not `pull_request_review`.** GitHub parks
  every run whose triggering actor is `Copilot` at `action_required` until a human
  approves it, so the event-driven version was created and never executed — silently,
  with nothing on the PR to say so (camunda/sdk-infra#42). The sweep asks instead of
  being told: it looks for an agent PR whose current head commit carries a non-approving
  bot review. Head moving is what marks a review addressed, which is the same staleness
  rule the CI path uses. Do not "simplify" this back to the event trigger. Only reviewers
  on the `bot-reviewers` allow-list (default: the Copilot reviewer) count, because their
  text reaches the agent with no human in the loop.

`sdk-release-failure-analysis.yml` follows the same split: `analyse` runs the agent
with read-only access (it reads the run's logs with `actions: read`) and hands over an
analysis file and a bundle; `publish` checks the bundle builds on the failed commit and
touches nothing under `.github/` (the App cannot push workflow changes), then opens the
PR and posts to Slack. The analysis is escaped before it reaches Slack and fenced in the
PR body, because the agent wrote it after reading untrusted logs.

Untrusted text (issue bodies, comments, reviews, CI logs) reaches the prompt only between
markers that carry a per-run nonce, framed as data the agent must not take instructions
from. That is a mitigation, not a boundary: the job split above is what limits the damage
if an injection works.

Before the prompt is built, `.github/scripts/flag-injection.sh` scans that text and, on a
match, a notice listing the matched *categories* (never the text) is added to the trusted
part of the prompt, above the untrusted block, with a `::warning::` in the log. It is a
deterministic heuristic that is easy to evade by rephrasing, so it only warns: it never
fails or skips the run, and it must not run in the credentialed `publish` job. Keep its
patterns precise, because CI logs legitimately mention tokens, workflows and shell
commands and a tripwire that always fires gets ignored.

`sdk-agent-auto-merge.yml` is the one place a person can be made a gate. With
`require-human-approval: true`, `ineligible_reason()` demands an `APPROVED` review on the
PR's *current head commit* from a `User` (not a `Bot`) whom the collaborator permission
endpoint reports as `admin` or `write` (maintain reports as `write`). `authorAssociation`
is deliberately not used: an org member with read-only access carries the same
association as a maintainer. A later push makes the approval stale, and any failed lookup
reads as "not approved". The input stays optional and off by default until
camunda/sdk-infra#85 decides the policy; callers must not be made to pass it.

With the gate on, the workflow **never arms auto-merge**. GitHub's auto-merge is
persistent: it merges whatever the head is when the required checks go green, and a push
by a write-capable account (the App that publishes the agent's follow-up commits) does not
disarm it, so an approval verified for one commit would carry a later, unreviewed one. The
`expectedHeadOid` on the enable request is checked once, at enable time, so pinning
`--auto` would not close that window. Instead the approved commit is merged **directly**
with `--match-head-commit <that sha>`, on the first pass where `mergeStateStatus` is
`CLEAN` (required checks passed, nothing blocking); GitHub refuses the merge if the head
has moved. A pass that finds the PR not yet clean does nothing and leaves it to the next
one, and any auto-merge armed before the gate was switched on is disabled. The cost is
latency: a merge waits for the next CI-success event or hourly sweep, and a PR whose
state is `UNSTABLE` (a non-required check failing) or `BEHIND` is not merged. The repo
still needs required status checks (without them `CLEAN` says nothing about CI), but no
longer needs `allow_auto_merge` for this path.

### Build & test

This repo has no build step. It publishes source files directly.

```bash
# Install devDependencies (for semantic-release dry-run)
npm install

# Run tests (release config helpers + branch array scenarios)
npm test

# Verify configs load without errors
node -e "require('./configs/release.config.base.cjs')"
node -e "require('./configs/commitlint.config.base.cjs')"

# Run scripts locally (Python 3.10+)
python3 scripts/sync-readme-snippets.py --help
python3 scripts/check-example-coverage.py --help

# Lint the workflows (schema + embedded bash)
actionlint
```

Tests live in `tests/` and use `node:test` (zero extra dependencies). They cover the release config helper functions and verify the branch array output under every branch scenario (main, current stable, older stable, missing env var). The semantic-release invariant (≥1 plain release branch) is asserted for all scenarios.

Full integration validation still happens in downstream SDK repos via their CI pipelines.

#### Workflow linting

Most of this repo is embedded bash inside reusable workflows that five SDK repos depend on, so the workflows are gated by [actionlint](https://github.com/rhysd/actionlint) in `ci.yml` (job `lint-workflows`). actionlint checks the workflow schema, the `${{ }}` expression syntax, and — via bundled [shellcheck](https://www.shellcheck.net/) — every `run:` block.

- **shellcheck must be installed** alongside actionlint. Without it, actionlint silently skips the shell scripts and the gate degrades to a schema-only check. CI asserts `shellcheck --version` for exactly this reason.
- **Composite actions under `actions/` are not linted.** actionlint only understands workflow files, so `run:` blocks in `actions/*/action.yml` go unchecked. Review those by hand.
- **`.github/actionlint.yaml`** holds the ignore list. It currently suppresses two false positives that predate actionlint 1.7.12: the `copilot-requests` permission scope and the `concurrency.queue` key.
- Both the CI job and local runs use the same pinned release (`1.7.12`, SHA256-verified on download), so local results match CI.


### Versioning

This repo uses two versioning schemes:

- **npm package**: Automated via [semantic-release](https://github.com/semantic-release/semantic-release) on the `main` branch. The version in `package.json` is `0.0.0-semantic-release` (sentinel — never edit manually).
- **GitHub refs**: The moving major tag `v1` only. The `Release` workflow moves it to every commit that lands on `main`, as a step after semantic-release. SDK repos pin `uses: camunda/sdk-infra/...` to the commit `v1` points to (`@<sha> # v1`), because the org requires actions to be pinned to a full commit SHA. Renovate keeps those pins on `v1`: a rule in each SDK's Renovate config opens an auto-merging digest update whenever `v1` moves, on `main` and the `stable/*` branches.

  The rule has to restrict Renovate to the `v1` tag itself. Without it, `helpers:pinGitHubActionDigestsToSemver` reads `@v1` as "the latest 1.x release", and the semver tags have moved on to 2.x, so it pinned the SDKs to `v1.19.0` (a December 3 commit) and dropped later fixes. It must be the last `packageRules` entry, so it overrides the stable-branch and major-update rules. `pinDigests` makes Renovate pin floating `@v1` refs even in repos that don't extend `helpers:pinGitHubActionDigestsToSemver` (PHP and Java don't):

  ```json
  {
    "matchManagers": ["github-actions"],
    "matchPackageNames": ["camunda/sdk-infra"],
    "extractVersion": "^(?<version>v1)$",
    "versioning": "loose",
    "pinDigests": true,
    "enabled": true,
    "automerge": true
  }
  ```

  Do **not** move `v1` by hand. Both `actions/checkout` and semantic-release fetch tags, and a `v1` that moves mid-run makes `git fetch --tags` fail with `! [rejected] v1 -> v1 (would clobber existing tag)`, turning an otherwise clean release red.

  A breaking change to a workflow's or action's interface gets a new major tag (`v2`), and consumers are migrated deliberately. Since `v1` now advances automatically, land that change behind a new tag rather than relying on withholding the pointer.

> [!IMPORTANT]
> **Never create a tag in this repo by hand.** `vX.Y.Z` belongs to semantic-release, which derives the next npm version from the highest semver tag reachable from `main`. A manual `v1.10.0` makes it believe 1.10.0 already shipped, so it skips to 1.11.0 and npm silently loses a version. `v1` belongs to the `Release` workflow, which advances it after every push to `main` and refuses to move it backward.

#### If a release fails after the tag is pushed

semantic-release pushes the tag *before* it publishes, so a failure in between (for example a transient `remote: fatal error in commit_refs` when pushing its git notes) leaves a tag with no npm release behind it. Re-running the workflow will **not** recover it: the tag is now reachable from `main` with no commits after it, so semantic-release correctly reports "no new release" and exits green having published nothing.

To recover, delete the orphaned tag and re-run:

```bash
git push origin :refs/tags/vX.Y.Z   # remote
git tag -d vX.Y.Z                   # local
gh run rerun <release-run-id>
```

Tags and npm are in sync when the highest `vX.Y.Z` tag, the highest `refs/notes/semantic-release-vX.Y.Z` ref, and `npm view @camunda8/sdk-infra version` all agree.

### Commit message guidelines

We use Conventional Commits (enforced by commitlint in CI).

Format:

```
<type>(optional scope): <subject>

<body>

BREAKING CHANGE: <explanation>
```

Allowed types:

```
feat fix chore docs style refactor test ci build perf
```

Rules:

- Subject length: 5–100 characters.
- Use imperative mood ("add support", not "added support").
- Lowercase subject (except proper nouns). No PascalCase subjects.
- Keep subject concise; body can include details, rationale, links.
- Prefix breaking changes with `BREAKING CHANGE:` in body or footer.

#### Review-comment fix-ups

Commits that address PR review comments must use `chore`, **not** `fix`.
`fix` commits trigger a patch release — review iterations are not user-facing bug fixes.

### Impact assessment

Changes to this repo propagate to all downstream SDKs. Before merging:

1. **Configs** (`configs/`): Verify the change is backwards-compatible or coordinate updates across all SDK repos. Test by temporarily pointing an SDK's `package.json` to the branch (`"@camunda8/sdk-infra": "github:camunda/sdk-infra#my-branch"`).
2. **Workflows** (`.github/workflows/`): Test with `@<branch>` ref in a downstream repo's CI before tagging.
3. **Actions** (`actions/`): Same as workflows — test with `@<branch>` ref first.
4. **Scripts** (`scripts/`): Run the script against each SDK's repo structure to verify output.

### Language-specific notes

- **Python SDK**: Uses `python-semantic-release` (configured in `pyproject.toml`), not Node.js `semantic-release`. The shared `release.config.base.cjs` does **not** apply to Python. Commitlint and scripts do apply.
- **C# SDK**: The `commitlint.config.base.cjs` is extended with `body-max-line-length: [2, 'always', 500]`. Release config appends C#-specific exec plugins for NuGet.
- **JS SDK**: Release config appends `@semantic-release/npm`, `@semantic-release/git`, `@semantic-release/github`.
