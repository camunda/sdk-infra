# sdk-infra

Shared infrastructure for Camunda SDK repositories. This repo provides reusable GitHub Actions workflows, composite actions, CLI tools, and shared configuration to eliminate duplication across SDK repos.

## What's included

| Directory | Purpose |
|-----------|---------|
| `.github/workflows/` | Reusable CI workflows (spec bundling, commitlint, integration testing, agent example coverage, API compatibility) |
| `actions/` | Composite GitHub Actions (start Camunda stack, sync snippets, check coverage, set up toolchain) |
| `docker/` | Shared Docker Compose files for integration testing |
| `scripts/` | Unified CLI tools (snippet sync, example coverage check, operation detection, API compatibility policy) |
| `configs/` | Shared commitlint and semantic-release base configurations |
| `schema/` | JSON schema for `operation-map.json` validation |
| `policies/` | Canonical contributor guidelines (AGENTS.md) |
| `templates/` | Canonical issue forms for SDK repos |

## SDK repo families

- **Orchestration Cluster API SDKs**, `orchestration-cluster-api-<lang>`: generated from the
  OpenAPI spec in `camunda/camunda`. The SDK major tracks the Camunda server minor (8.10 → 10.x),
  with `stable/N` lines.
- **Console API clients**, `console-api-<lang>`: generated from the SaaS Console (Administration)
  API spec published at `console.cloud.camunda.io`. Versioned independently of Camunda releases.
  [`console-api-js`](https://github.com/camunda/console-api-js) is the reference implementation.

These parts are built around the Orchestration Cluster and do not apply to the Console
API clients: spec bundling, the spec-ref guard, operation coverage and the agent workflows
(sections 1, 5 and 6 below, `sdk-spec-ref-guard.yml`, `sdk-detect-new-ops.yml`), and the
integration-test stack (section 3, `docker/`), which runs an Orchestration Cluster, not the SaaS
Console. The Console API clients reuse the README snippet sync, commitlint, issue labelling, the
shared configs, `sdk-breaking-change-guard.yml`, `sdk-security-gate.yml` and `sdk-slack-notify.yml`.

The shared release config gives `main` an alpha prerelease role and needs a `stable/N` branch
named by `CAMUNDA_SDK_CURRENT_STABLE_MAJOR` as the release branch. Until both exist,
semantic-release fails on `main` with `ERELEASEBRANCHES`.

## Quick start for SDK repos

### 1. Spec bundling (reusable workflow)

```yaml
# .github/workflows/ci.yml
jobs:
  bundle:
    uses: camunda/sdk-infra/.github/workflows/sdk-bundle-spec.yml@v1
    with:
      spec-ref: stable/8.9
```

To keep the committed spec current through a pull request instead (CI and releases then
build from the committed spec only), call `sdk-spec-sync.yml` from one scheduled workflow
on `main`. Each base branch needs `spec-refresh-commands`/`spec-refresh-artifacts` in
`.github/sdk-agent.yml` and `generated-paths`/`regenerate` in `.github/backport.yml`, and
the repo's squash commits must be headed by the PR title ("Default to pull request title"):

```yaml
# .github/workflows/spec-sync.yml
on:
  schedule:
    - cron: '23 * * * *'
  workflow_dispatch:
    inputs:
      branch:
        required: false
jobs:
  spec-sync:
    permissions:
      contents: read
      pull-requests: read
      id-token: write
    uses: camunda/sdk-infra/.github/workflows/sdk-spec-sync.yml@v1
    secrets:
      VAULT_ADDR: ${{ secrets.VAULT_ADDR }}
      VAULT_JWT_PATH: ${{ secrets.VAULT_JWT_PATH }}
      VAULT_JWT_ROLE: ${{ secrets.VAULT_JWT_ROLE }}
      VAULT_JWT_AUDIENCE: ${{ secrets.VAULT_JWT_AUDIENCE }}
    with:
      branches: main
      daily-branches: stable/10
      branch: ${{ inputs.branch }}
```

### 2. Commitlint (reusable workflow)

```yaml
  commitlint:
    uses: camunda/sdk-infra/.github/workflows/sdk-commitlint.yml@v1
```

### 3. Start Camunda for integration tests (composite action)

```yaml
  integration:
    steps:
      - uses: camunda/sdk-infra/actions/start-camunda@v1
        with:
          stack: full
          version: 8.10.0
```

### 4. Sync README snippets (composite action)

```yaml
  snippets:
    steps:
      - uses: camunda/sdk-infra/actions/sync-readme-snippets@v1
        with:
          lang: python
          check: true
```

### 5. Check example coverage (composite action)

```yaml
  coverage:
    steps:
      - uses: camunda/sdk-infra/actions/check-example-coverage@v1
        with:
          operation-map: examples/operation-map.json
```

### 6. Agent example coverage (reusable workflows)

When the daily coverage check files a "Missing example coverage" issue, these run the
Copilot CLI against the repo and open a pull request with the examples. The caller owns
only the triggers, the permissions, and the commands that define "verified" here.

```yaml
# .github/workflows/agent-example-coverage.yml
on:
  issues:
    types: [labeled]

permissions: {}

jobs:
  implement:
    if: github.event.label.name == 'new-operations'
    permissions:
      contents: read
      id-token: write
      copilot-requests: write
      issues: write
    uses: camunda/sdk-infra/.github/workflows/sdk-agent-example-coverage.yml@v1
    secrets:
      VAULT_ADDR: ${{ secrets.VAULT_ADDR }}
      VAULT_JWT_PATH: ${{ secrets.VAULT_JWT_PATH }}
      VAULT_JWT_ROLE: ${{ secrets.VAULT_JWT_ROLE }}
      VAULT_JWT_AUDIENCE: ${{ secrets.VAULT_JWT_AUDIENCE }}
    with:
      language: go
      issue-number: ${{ github.event.issue.number }}
      verify-commands: |
        make check
```

A companion `sdk-agent-pr-followup.yml` reacts to feedback on the resulting pull request
— a `/agent fix` comment, a failing CI run, or a review from another bot. The bot-review
path runs on an hourly `schedule` rather than on `pull_request_review`, because GitHub
parks any run the `Copilot` actor triggers behind manual approval.

`sdk-agent-auto-merge.yml` queues an agent pull request for GitHub's auto-merge once its
threads are resolved, no changes are requested and its diff stays inside `allowed-paths`.
Rulesets on these repos require no approvals, so by default a human never has to look at
what merges. Set `require-human-approval: true` to also require an approval, on the
pull request's current head commit, from a person with write access (bot approvals,
the Copilot reviewer included, never count; a later push makes the approval stale). With
it on, auto-merge is not armed: the approved commit is merged directly, pinned to that
commit, once GitHub reports the pull request clean, so a later push cannot ride on the
approval. A merge can therefore lag by one sweep interval. The input is optional and
defaults to `false`.

Text that reaches the agent from outside (issue bodies, comments, bot reviews, CI logs)
is passed between per-run nonce markers as data to be ignored as instructions. A small
scan, `.github/scripts/flag-injection.sh`, additionally warns the agent when that text
looks like instructions aimed at it. That is a mitigation, easy to evade: what limits an
injection that gets through is that the agent job holds no credentials.

Declare any tracked file the verify commands legitimately regenerate (a lockfile, a
recorded fixture) in `verify-artifacts`; anything they touch outside that allow-list
fails the run rather than being swept into the commit.

In the SDKs that bundle the spec fresh on every CI run — js, python and csharp — a new
upstream operation fails the coverage check on every open pull request at once, none of
which caused it. `sdk-coverage-gap-dispatch.yml` reacts to that by dispatching the
detector above, so the gap is fixed once against `main`, and leaves a single comment
explaining the red check rather than pushing a commit onto someone else's branch.

### 7. Issue labelling (reusable workflow + issue forms)

Labels issues from the issue form and from `Type:` / `Found-by:` / `Affects:` / `Severity:` lines in the body, so issues opened by agents over the API are labelled the same way as ones from the browser. See [policies/AGENTS.md](policies/AGENTS.md#opening-issues) for the conventions. Copy [templates/ISSUE_TEMPLATE/](templates/ISSUE_TEMPLATE/) to `.github/ISSUE_TEMPLATE/` (GitHub reads forms only from the repo itself), and add:

```yaml
# .github/workflows/issue-labels.yml
on:
  issues:
    types: [opened, edited, reopened, labeled, unlabeled]
permissions:
  issues: write
jobs:
  label:
    uses: camunda/sdk-infra/.github/workflows/sdk-issue-labels.yml@v1
```

### 8. Backport with regeneration (reusable workflow)

SDK repos commit generated code and squash-merge, so cherry-picking a fix from `main` onto `stable/N` would carry generated code built from `main`'s newer spec. `sdk-backport.yml` backports the commit and then regenerates on the target branch. Design: camunda/orchestration-cluster-api-js#649, camunda/sdk-infra#81.

```yaml
# .github/workflows/backport.yml
name: Backport
on:
  pull_request:
    types: [closed, labeled]
  issue_comment:
    types: [created]
permissions: {}
jobs:
  backport:
    # The same gate as sdk-backport.yml's own, here so that concurrency (below) only
    # admits backport events: at workflow level, an unrelated comment or label would
    # replace a pending backport run in the group, and the requested target be lost.
    if: >-
      (
        github.event_name != 'issue_comment' &&
        github.event.pull_request.merged &&
        (github.event.action == 'closed' || startsWith(github.event.label.name, 'backport '))
      ) || (
        github.event_name == 'issue_comment' &&
        github.event.issue.pull_request &&
        github.event.comment.user.id != 290741040 &&
        contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association) &&
        startsWith(github.event.comment.body, '/backport')
      )
    concurrency:
      group: backport-${{ github.event.pull_request.number || github.event.issue.number }}
      cancel-in-progress: false
    permissions:
      contents: read
      id-token: write        # Vault JWT for the App key
      pull-requests: write  # failure comments when the App token is unavailable
    uses: camunda/sdk-infra/.github/workflows/sdk-backport.yml@v1
    secrets:
      VAULT_ADDR: ${{ secrets.VAULT_ADDR }}
      VAULT_JWT_PATH: ${{ secrets.VAULT_JWT_PATH }}
      VAULT_JWT_ROLE: ${{ secrets.VAULT_JWT_ROLE }}
      VAULT_JWT_AUDIENCE: ${{ secrets.VAULT_JWT_AUDIENCE }}
```

```yaml
# .github/backport.yml (commit it to main AND to every stable/N it should apply to)
language: go                 # optional: runs actions/setup-sdk-toolchain
generated-paths:             # restored from the target branch, then regenerated
  - external-spec
  - client
  - pb
  - facade_generated.go
# Must regenerate from the committed spec, not refetch it. Compile the tests too,
# so a backport that breaks only test files fails here rather than in CI.
regenerate: ./scripts/generate.sh && go vet ./...
# post-cherry-pick:          # optional: adapt hand-written code to the target branch (below)
# do-not-backport:           # optional, e.g. C# stable/9 whose generator diverged
#   - paths: [generator/**]
#     from: [main]
#     reason: the stable/9 generator diverged from main
```

```yaml
# .github/actions/codegen-setup/action.yml (optional: setup the toolchain action lacks)
name: Codegen setup
runs:
  using: composite
  steps:
    - uses: actions/setup-java@<sha> # vX.Y.Z
      with: { distribution: temurin, java-version: '21' }
```


Label a merged PR `backport stable/10` (labelling after the merge works too), or comment `/backport` on it. For each label, the workflow opens a backport PR as `camunda-sdk-automation` (so the target branch's required CI runs) with the whole commit cherry-picked: hand-written code, infra and generator changes. On each backport branch it then restores `generated-paths` from the target branch, runs `regenerate` there, and pushes the result as a separate `chore(gen): regenerate for backport of #N` commit. That replaces main's generated output and clears cherry-pick conflicts in generated files.

`.github/backport.yml` and `.github/actions/codegen-setup` are read from the **target** branch, so each stable line describes its own generator; a target branch without the config gets a failure comment rather than a guess (schema: [schema/backport.schema.json](schema/backport.schema.json)). The regeneration runs with a read-only token and no secrets; a separate job pushes its commits only as a fast-forward of the backport branch in which the regeneration commit touches nothing but generated paths and the adapt commit (below) nothing but hand-written files the backport changes. If `regenerate` changes anything outside `generated-paths` (a generator output missing from the list, or build output that isn't gitignored), the backport fails and names the files, rather than publishing the source branch's copy of them. Failures (conflicts in hand-written code, a regeneration that fails because the change needs spec the target lacks, stray regenerated files, a `do-not-backport` hit) are reported as comments on the backport PR.

**Adapting hand-written code (`post-cherry-pick`).** Some differences between `main` and a stable line are mechanical, such as Go's major version in the module path (`/v11` on `main`, `/v10` on `stable/10`), so every backport that touches an import needs the same edit. `post-cherry-pick` is a command run after the cherry-pick and before regeneration, in the same credential-less job. Its changes are pushed as a separate `chore: adapt backport of #N to stable/N` commit, and only if it changes nothing but hand-written files the backport already changes; anything else fails the backport. It gets `BACKPORT_BASE` (the target branch), `BACKPORT_SOURCE_BASE` (the source PR's base branch), `BACKPORT_SOURCE_COMMIT` (the source PR's merge commit; read the source side's state from it, since the base branch may have moved on) and `BACKPORT_CHANGED_FILES` (a NUL-separated list of the hand-written files the backport changes, generated paths excluded). For Go:

```yaml
post-cherry-pick: |
  src=$(git show "${BACKPORT_SOURCE_COMMIT}:go.mod" | awk '$1 == "module" {print $2; exit}')
  dst=$(awk '$1 == "module" {print $2; exit}' go.mod)
  [ "$src" = "$dst" ] && exit 0
  while IFS= read -r -d '' f; do
    [ -f "$f" ] || continue   # deleted, or a rename's old path
    case "$f" in *.go|*.md) SRC="$src" DST="$dst" perl -pi -e 's{\Q$ENV{SRC}\E(?![A-Za-z0-9_-])}{$ENV{DST}}g' -- "$f" || exit 1 ;; esac
  done < "$BACKPORT_CHANGED_FILES"
```

**Conflicts.** When the cherry-pick conflicts, korthout/backport-action commits the conflict markers as ` BACKPORT-CONFLICT`, which commitlint rejects. The workflow rewords that commit to the source PR's title (only the message changes) and comments on the backport PR with the conflicted files. Resolve them on the backport branch, then comment `/backport` on the source PR to adapt and regenerate it.

A conflict doesn't always show markers. If the source changes a file that doesn't exist on the target yet (a modify/delete conflict), the action commits `main`'s **whole file**. The backport PR then looks clean but is a draft, and it carries code from other PRs that haven't been backported. Treat every draft backport PR as conflicted.

**Merging backports: dependent fixes.** Each backport is cut from the target branch as it is when the source PR merges. If fix B on `main` builds on fix A, and B's backport is cut before A's backport lands on `stable/N`, B's backport either conflicts (it is a draft) or fails CI because it lacks A. To avoid this:

1. Merge backport PRs in the order their source PRs merged on `main`.
2. Once A's backport is on `stable/N`, rebuild B's backport instead of resolving it by hand:

   ```bash
   git fetch origin
   git switch -C backport-<B>-to-stable/N origin/stable/N
   git cherry-pick -x <B's merge commit on main>
   git push --force-with-lease=backport-<B>-to-stable/N:<old head> origin backport-<B>-to-stable/N
   ```

   Don't build or adapt it by hand: the branch still carries `main`'s generated code. Comment `/backport` on B's source PR, which runs `post-cherry-pick` and regenerates. Mark the PR ready once its CI passes on the result.

Automating both steps (auto-merging clean backports, and rebuilding drafted ones when the target branch moves) is tracked in camunda/sdk-infra#110.

PRs from forks get no secrets on `pull_request`; backport those with a `/backport` comment.

### 9. Public-API compatibility guard (reusable workflow)

`sdk-api-compat.yml` blocks changes to a `stable/N` line that would break customer code
compiled against a published `N.x` release. It owns the policy; your repo supplies only the
language tool, as a `compare` command run as `<compare> <old-dir> <new-dir>` that exits
`0` (no breaks), `1` (breaks) or anything else (tool error, always fails).

```yaml
# .github/workflows/api-compat.yml
on:
  pull_request:
    branches: ["stable/**"]
    # labeled/unlabeled re-evaluate the label; edited re-evaluates a retargeted PR.
    types: [opened, synchronize, reopened, labeled, unlabeled, edited]
permissions:
  contents: read
concurrency:
  group: api-compat-${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  api-compat:
    uses: camunda/sdk-infra/.github/workflows/sdk-api-compat.yml@v1
    with:
      language: go
      setup-commands: go -C tools/apicompat build -o "$RUNNER_TEMP/apicompat" .
      compare: 'f() { "$RUNNER_TEMP/apicompat" --baseline-dir "$1" --repo "$2"; }; f'
```

- **`mode: pr`** (default) compares the PR with its base branch, so a PR answers only for its own
  changes. **`mode: release`** (call it from the release workflow before tagging) compares the
  checked-out `ref` with the last published release of the major.
- The major is `N` from `stable/N` (override with `major`). Its published releases are the tags
  matching `tag-pattern` (default `v{major}.*`, prereleases ignored). With none yet, the check
  passes: there is nothing to protect.
- The `api-break-approved` label (or `approved: true`) makes a break pass; the breaks are still
  listed as a warning and in the step summary. Without it the job fails with a hint to apply the
  label or make the change backward compatible.

Run the same policy locally with `scripts/api-compat.sh` (see its header for the environment
variables), e.g.
`API_COMPAT_MODE=release API_COMPAT_MAJOR=8 API_COMPAT_COMPARE=./my-compare.sh bash scripts/api-compat.sh`.

### 10. Security gate (reusable workflow)

Blocks the publish job while the release ref has open code scanning, Dependabot or secret
scanning alerts at `high` or above. Setup, the per-trigger `ref` input and the hotfix
override are covered in [MIGRATION.md § 1.4](MIGRATION.md#14-security-gate).

```yaml
security-gate:
  permissions: { contents: read, security-events: read, id-token: write }
  uses: camunda/sdk-infra/.github/workflows/sdk-security-gate.yml@v1
  with:
    override-reason: ${{ vars.SECURITY_GATE_OVERRIDE_REASON }}
    override-expires: ${{ vars.SECURITY_GATE_OVERRIDE_EXPIRES }}
  secrets: inherit
publish:
  needs: [security-gate]
```

### 11. Shared configs

```js
// commitlint.config.cjs
module.exports = require('@camunda8/sdk-infra/configs/commitlint.config.base.cjs');

// release.config.cjs
const base = require('@camunda8/sdk-infra/configs/release.config.base.cjs');
module.exports = { ...base, plugins: [...base.plugins, /* language-specific */] };

// release.config.cjs, tag-only: nothing is committed to the release branch
module.exports = base._helpers.tagOnly({
  ...base,
  plugins: [...base._helpers.plugins({ changelog: false }), /* language-specific, no @semantic-release/git */],
});
```

## Local development tools

The scripts in `scripts/` can be run directly with Python 3.10+:

```bash
# Sync README snippets
python3 scripts/sync-readme-snippets.py --lang csharp --readme ../my-sdk/README.md --examples-dir ../my-sdk/docs/examples --check

# Check example coverage
python3 scripts/check-example-coverage.py --spec ../my-sdk/external-spec/bundled/rest-api.bundle.json --map ../my-sdk/examples/operation-map.json

# Classify a spec change as none/chore/fix/feat/breaking, with the commit title and body it releases under
node scripts/spec-diff.mjs --old old/rest-api.bundle.json --new new/rest-api.bundle.json
```

## Versioning

The two distribution channels are versioned separately.

- **npm package** (`@camunda8/sdk-infra`) — released by semantic-release from `main`. The
  version in `package.json` is a sentinel and is never edited by hand.
- **Reusable workflows and composite actions** — the moving major tag `v1` only. SDK repos
  pin to it (`@v1`), and the `Release` workflow moves the tag forward on every push to
  `main`. A breaking change to a workflow's or action's interface gets a new major tag
  (`v2`) and consumers are migrated deliberately; additive changes stay within the current
  major.

The two channels share one tag namespace. `vX.Y.Z` belongs to semantic-release and is never
created by hand — see AGENTS.md for why a manual one silently costs an npm release.

## Language-specific notes

### Python SDK

- **Release config**: Python uses `python-semantic-release` (configured in `pyproject.toml`), not Node.js `semantic-release`. The shared `release.config.base.cjs` does **not** apply to Python.
- **Docker stack**: Python only uses the lightweight (single-service) Docker stack. The `stack: full` option is not applicable.

### TypeScript/JS SDK

- **Snippet files**: The JS SDK stores import-only snippets in `.txt` files (e.g., `readme-imports.txt`). The unified sync script includes `.txt` in the TypeScript file extensions.
- **Multi-source markers**: Composite regions spanning multiple source files use comma-separated paths in the snippet marker (e.g., `examples/readme-imports.txt,examples/readme.ts`).

### C# SDK

- **Additional CI checks**: The C# SDK has a `check-overwrite-completeness.js` guard that is C#-specific and not included in shared infra.
