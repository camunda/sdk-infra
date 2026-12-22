import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The agent and auto-merge workflows decide, in embedded bash, who may start a
// privileged run and what may be merged unattended. Nothing else exercises those
// decisions, so these tests pin the invariants that must never be dropped. They
// read the workflow text on purpose: the gates are the text.

const WORKFLOWS = join(fileURLToPath(new URL('..', import.meta.url)), '.github/workflows');
const read = (name) => readFileSync(join(WORKFLOWS, name), 'utf8');
const all = readdirSync(WORKFLOWS).filter((n) => /\.ya?ml$/.test(n));
const code = (text) => text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

test('pull_request_target is confined to the Slack notifier, which never checks out PR code', () => {
  // sdk-slack-community-notify.yml can still be called from pull_request_target
  // (where a repo's Actions policy allows it) so that fork PRs can be announced.
  // That is safe only while it never checks out or executes PR-controlled code.
  // Its one checkout is the scheduled sweep's copy of camunda/sdk-infra, in a job
  // that only runs on schedule or workflow_dispatch.
  const allowed = 'sdk-slack-community-notify.yml';
  for (const name of all) {
    const text = code(read(name));
    if (name === allowed) {
      assert.doesNotMatch(text, /git (clone|checkout|fetch)|gh pr checkout/, `${name} must not check out PR code`);
      const [beforeSweep, sweep = ''] = text.split(/^  sweep:$/m);
      assert.doesNotMatch(beforeSweep, /actions\/checkout/, `${name} may only check out in the sweep job`);
      assert.match(
        sweep,
        /^    if: github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'$/m,
        'the sweep job must only run on schedule or workflow_dispatch',
      );
      assert.doesNotMatch(sweep, /^  [a-z][\w-]*:$/m, 'the sweep job must be the last job');
      const checkouts = sweep.split(/^\s*-?\s*uses: actions\/checkout@/m).slice(1);
      assert.equal(checkouts.length, 1, 'the sweep checks out exactly once');
      assert.match(checkouts[0], /^\s+repository: camunda\/sdk-infra$/m, 'the sweep may only check out camunda/sdk-infra');
    } else {
      assert.doesNotMatch(text, /pull_request_target/, `${name} must not use pull_request_target`);
    }
  }
});

test('/agent fix is limited to repository collaborators', () => {
  const text = code(read('sdk-agent-pr-followup.yml'));
  assert.match(
    text,
    /case "\$first_line" in\n\s*"\/agent fix"\*\) ;;\n\s*\*\)[^\n]*\bexit 0 ;;\n\s*esac/,
    'only a comment whose first line starts with /agent fix may continue',
  );
  const gate = /case "\$COMMENT_ASSOC" in\s*OWNER\|MEMBER\|COLLABORATOR\) ;;\s*\*\)/;
  assert.match(text, gate, 'author_association must be limited to OWNER|MEMBER|COLLABORATOR');
  // The default arm must stop the run before the PR is selected; matching the arm alone
  // would still pass if its `exit 0` were dropped and non-collaborators fell through.
  const rejects = /\*\)(?:(?!;;)[\s\S])*?\n\s*exit 0\s*\n\s*;;\s*\n\s*esac\s*\n\s*pr="\$ISSUE_PR_NUMBER"/;
  assert.match(text, rejects, 'non-collaborators must exit before the pull request is selected');
});

test('the follow-up agent ignores its own comments and reviews', () => {
  const text = code(read('sdk-agent-pr-followup.yml'));
  assert.match(text, /github-actions\\\[bot\\\]\|camunda-sdk-automation\\\[bot\\\]\) return 0/);
  assert.match(text, /is_self "\$COMMENT_AUTHOR" && \{[^}\n]*\bexit 0; \}/, 'an own comment must end the run');
  assert.match(
    text,
    /if is_self "\$\{found#\* \}"; then\n(?:(?!\n\s*fi\b)[\s\S])*?\n\s*continue\n\s*fi\b/,
    'an own review must skip the pull request',
  );
});

test('agent candidate selection excludes fork heads', () => {
  // Every selection path lists PRs separately, so each `gh pr list` needs its own filter.
  const OWNER_FILTER = /headRepositoryOwner\.login == (env\.GITHUB_REPOSITORY_OWNER|\\"\$\{GITHUB_REPOSITORY_OWNER\}\\")/;
  for (const name of ['sdk-agent-pr-followup.yml', 'sdk-agent-auto-merge.yml']) {
    const lines = code(read(name)).split('\n');
    const calls = lines.flatMap((l, i) => (/gh pr list\b/.test(l) ? [i] : []));
    assert.ok(calls.length > 0, `${name}: expected a gh pr list selection`);
    for (const [n, i] of calls.entries()) {
      // The --jq filter spans several quoted lines; look a few lines on, but never into the next call.
      const end = Math.min(i + 10, calls[n + 1] ?? lines.length);
      assert.match(
        lines.slice(i, end).join('\n'),
        OWNER_FILTER,
        `${name}:${i + 1}: this selection must only consider PRs whose head repo belongs to the repository owner`,
      );
    }
  }
});

test('auto-merge only queues bot-authored, non-draft, non-held PRs', () => {
  const text = code(read('sdk-agent-auto-merge.yml'));
  // The negation is the gate: without `!` bots would be rejected and humans let through.
  assert.match(
    text,
    /if ! jq -e '\.author\.is_bot == true' \/tmp\/pr\.json >\/dev\/null; then\n(?:(?!\n\s*fi\b)[\s\S])*?\n\s*return\n/,
    'a PR whose author is not a bot must be rejected',
  );
  assert.match(text, /select\(\.isDraft == false\)/, 'drafts must be excluded');
  assert.match(
    text,
    /if jq -e --arg l "\$HOLD_LABEL" 'any\(\.labels\[\]; \.name == \$l\)' \/tmp\/pr\.json >\/dev\/null; then\n(?:(?!\n\s*fi\b)[\s\S])*?\n\s*return\n/,
    'a PR carrying the hold label must be rejected',
  );
  assert.match(text, /startswith\(env\.AGENT_BRANCH_PREFIX\)/, 'only agent branches are eligible');
  assert.match(text, /--disable-auto/, 'auto-merge must be withdrawn when a PR stops qualifying');
});

test('jobs that run the Copilot CLI declare explicit permissions', () => {
  for (const name of ['sdk-agent-pr-followup.yml', 'sdk-agent-example-coverage.yml']) {
    const text = code(read(name));
    const jobsAt = text.indexOf('\njobs:\n');
    assert.ok(jobsAt >= 0, `${name}: expected a jobs: section`);
    // Job IDs may contain `_` and start with a letter or `_`; anything narrower lets one job's
    // block swallow the next, so its permissions could satisfy the check for both.
    const jobs = text
      .slice(jobsAt)
      .split(/\n  (?=[A-Za-z_][A-Za-z0-9_-]*:[ \t]*\n)/)
      .filter((j) => /copilot --yolo|copilot -p|@github\/copilot/.test(j));
    assert.ok(jobs.length > 0, `${name}: expected a job that runs the Copilot CLI`);
    for (const job of jobs) {
      assert.match(job, /\n    permissions:/, `${name}: a Copilot job has no explicit permissions`);
    }
  }
});

test('comment and review text reaches the agent through a file, not an expansion in the prompt', () => {
  const text = code(read('sdk-agent-pr-followup.yml'));
  assert.match(text, /printf '%s\\n' "\$COMMENT_BODY" > \/tmp\/feedback\.md/);
  const step = /\n\s+- name: Run Copilot CLI\n([\s\S]*?)(?=\n\s+- name: )/.exec(text);
  assert.ok(step, 'expected a "Run Copilot CLI" step');
  const agent = step[1];
  assert.match(agent, /\{\n[\s\S]*sed 's\/\^\/  \/' \/tmp\/feedback\.md\n[\s\S]*\} > \/tmp\/prompt\.md/, 'the prompt must include the feedback file');
  assert.match(agent, /copilot --yolo -p "\$\(cat \/tmp\/prompt\.md\)"/, 'the agent must be given the assembled prompt');
  assert.doesNotMatch(agent, /\$\{?(COMMENT_BODY|REVIEW_BODY)\b|\$\{\{\s*github\.event\./, 'the agent step must not read feedback text directly');
});

test('user-controlled event text is only ever bound to an env var', () => {
  // `${{ }}` is substituted into the script before bash parses it, so a title or body
  // expanded inside `run:` (or a prompt) is code injection. An env var is passed as data.
  // Any expression that reads the field counts, not just a bare one: `|| ''` or toJSON()
  // still substitute the text into the script.
  const UNTRUSTED =
    /\$\{\{(?:(?!\}\}).)*github\.event\.(comment|review|issue|pull_request|discussion)\.(body|title)\b(?:(?!\}\}).)*\}\}/;
  const ENV_BINDING = /^\s+[A-Za-z_][A-Za-z0-9_]*:\s*\$\{\{(?:(?!\}\}).)*\}\}\s*$/;
  const indent = (l) => /^ */.exec(l)[0].length;
  // Lines inside a `key: |` / `key: >` block scalar are text (a script, a heredoc), however
  // YAML-like they look.
  const blockScalarLines = (lines) => {
    const inside = new Set();
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^(\s*(?:-\s+)?)[^\s#][^:]*:\s*[|>][-+0-9]*\s*(?:#.*)?$/.exec(lines[i]);
      if (!m) continue;
      let j = i + 1;
      while (j < lines.length && (lines[j].trim() === '' || indent(lines[j]) > m[1].length)) inside.add(j++);
      i = j - 1;
    }
    return inside;
  };
  const offenders = [];
  let seen = 0;
  for (const name of all) {
    const lines = read(name).split('\n');
    const scalar = blockScalarLines(lines);
    const isYamlComment = (k) => !scalar.has(k) && /^\s*#/.test(lines[k]);
    lines.forEach((line, i) => {
      if (!UNTRUSTED.test(line) || isYamlComment(i)) return;
      seen += 1;
      let p = i - 1;
      while (p >= 0 && (lines[p].trim() === '' || isYamlComment(p) || indent(lines[p]) >= indent(line))) p -= 1;
      const inEnv = !scalar.has(i) && p >= 0 && /^\s*env:\s*$/.test(lines[p]);
      if (!inEnv || !ENV_BINDING.test(line)) offenders.push(`${name}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.ok(seen > 0, 'expected at least one env binding of event text');
  assert.deepEqual(offenders, [], `event text expanded outside an env binding:\n${offenders.join('\n')}`);
});

test('sdk-backport runs the SDK generator without credentials and pushes only verified bundles', () => {
  const text = code(read('sdk-backport.yml'));
  const jobsAt = text.indexOf('\njobs:\n');
  const jobs = Object.fromEntries(
    text
      .slice(jobsAt + '\njobs:\n'.length)
      .split(/\n(?=  [A-Za-z_][A-Za-z0-9_-]*:[ \t]*\n)/)
      .map((j) => [/^  ([A-Za-z0-9_-]+):/.exec(j)[1], j]),
  );
  assert.deepEqual(Object.keys(jobs), ['backport', 'regenerate', 'publish']);

  // The generator is repo code from the cherry-picked branch: no OIDC token, no secrets,
  // no persisted git credentials, and a read-only GITHUB_TOKEN.
  const regen = jobs.regenerate;
  assert.match(regen, /\n    permissions:\n      contents: read\n(?!      \S)/, 'regenerate must be contents: read only');
  assert.doesNotMatch(regen, /id-token|secrets\.|app-token|vault-action/);
  const checkouts = regen.match(/uses: actions\/checkout@[\s\S]*?(?=\n      - |$)/g) ?? [];
  assert.ok(checkouts.length >= 3);
  for (const c of checkouts) assert.match(c, /persist-credentials: false/);
  // Configuration and setup come from the target branch, never from the backport branch.
  assert.match(regen, /ref: \$\{\{ matrix\.base \}\}\n\s+path: \.backport-base/);
  assert.match(regen, /cfg=\.backport-base\/\.github\/backport\.yml/);
  assert.match(regen, /uses: \.\/\.backport-base\/\.github\/actions\/codegen-setup/);

  // The post-cherry-pick command runs here, without credentials, and its commit is
  // checked against the files the backport changes before anything is committed.
  assert.match(regen, /bash -c "\$adapt"/);
  assert.match(regen, /BACKPORT_CHANGED_FILES="\$\{RUNNER_TEMP\}\/hand-written\.txt"/, 'only hand-written files are offered');
  // The hook reads the source PR's own merge commit, not its base branch's moving tip.
  assert.match(regen, /BACKPORT_SOURCE_COMMIT="\$SOURCE_COMMIT"/);
  assert.match(regen, /\[\[ "\$SOURCE_COMMIT" =~ \^\[0-9a-f\]\{40\}\$ \]\] && git cat-file -e "\$\{SOURCE_COMMIT\}\^\{commit\}"/);
  assert.ok(regen.indexOf('check-adapt') < regen.indexOf('chore: adapt backport'), 'check before commit');
  // Committed conflict markers fail the backport on both paths, with and without regeneration.
  assert.equal((regen.match(/git grep -lE '\^\(<<<<<<<\|>>>>>>>\) ' HEAD/g) ?? []).length, 2);
  // Nothing checks out the source PR's head; korthout cherry-picks the merged commit.
  assert.doesNotMatch(text, /github\.event\.pull_request\.head/);

  // publish takes the PR list from the backport job and pushes a bundle only as a
  // fast-forward of exactly the reported adapt and regeneration commits, each
  // checked against its own rule.
  const pub = jobs.publish;
  assert.match(pub, /done < <\(jq -r '\.\[\] \| "\\\(\.pr\) \\\(\.branch\) \\\(\.base\)"' <<< "\$PRS"\)/);
  assert.match(pub, /git merge-base --is-ancestor "origin\/\$\{branch\}" "\$sha"/);
  assert.match(pub, /mapfile -t actual < <\(git rev-list --reverse "origin\/\$\{branch\}\.\.\$\{sha\}"\)/);
  assert.match(pub, /\[ "\$\{#expected\[@\]\}" = 0 \] \|\| \[ "\$\{#actual\[@\]\}" != "\$\{#expected\[@\]\}" \] \|\| \[ "\$\{actual\[\*\]\}" != "\$\{expected\[\*\]\}" \]/);
  assert.match(pub, /\[\[ "\$c" =~ \^\[0-9a-f\]\{40\}\$ \]\] \|\| \{ echo [^\n]*return 1; \}$/m, 'each reported commit is one full id');
  // A failed diff yields an empty list that passes the path checks, so it must stop the push.
  for (const m of pub.matchAll(/git diff -z[^\n]*/g)) assert.match(m[0], /\|\| return 1$/, m[0]);
  assert.match(pub, /if ! node \.sdk-infra\/scripts\/backport-config\.mjs check-adapt[^\n]*\\\n[^\n]*; then\n[^\n]*\n\s*return 1\n/);
  assert.ok(pub.indexOf('check-adapt') < pub.indexOf('git push'), 'the adapt check must precede the push');
  // An adapt commit is only accepted when the target's own config enables the hook.
  assert.match(pub, /if \[ -n "\$adapt_sha" \] && \[ -z "\$\(jq -r '\.\["post-cherry-pick"\] \/\/ ""' "\$\{RUNNER_TEMP\}\/cfg-\$\{pr\}\.json"\)" \]; then\n[^\n]*\n\s*return 1\n/);
  assert.match(pub, /if ! node \.sdk-infra\/scripts\/backport-config\.mjs check-diff[^\n]*; then\n[^\n]*\n\s*return 1\n/);
  assert.ok(pub.indexOf('check-diff') < pub.indexOf('git push'), 'the diff check must precede the push');
  // Every backport PR the publish step did not report on gets a comment from a step
  // that does not depend on Vault, the App token or the publish step succeeding.
  assert.match(pub, /- name: Report unpublished backports\n\s+if: always\(\) && env\.PRS != '\[\]'\n\s+env:\n\s+GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(pub, /grep -qx "\$pr" "\$reported" \|\| comment "\$pr"/, 'a failure without its own comment must be reported');
  assert.doesNotMatch(pub, /bash -c|\.\/scripts\/|codegen-setup|setup-sdk-toolchain/, 'publish must not run repo code');
});

test('sdk-backport rewords conflict commits only with a lease, in the backport job', () => {
  const text = code(read('sdk-backport.yml'));
  const step = /- name: Reword conflict commits\n[\s\S]*?(?=\n  [a-z]+:\n|\n      - name: )/.exec(text)?.[0];
  assert.ok(step, 'the reword step exists');
  assert.ok(text.indexOf('Reword conflict commits') < text.indexOf('\n  regenerate:\n'), 'it runs before regeneration');
  assert.match(step, /\[\[ "\$subject" =~ \^\[\[:space:\]\]\*BACKPORT-CONFLICT\[\[:space:\]\]\*\$ \]\] \|\| continue/);
  assert.match(step, /git push -q --force-with-lease="refs\/heads\/\$\{branch\}:\$\{old\}"/);
  assert.doesNotMatch(step, /git push[^\n]*(--force(?!-with-lease)|\s-f\s)/, 'never a plain force push');
});

test('sdk-backport only lets people with write access trigger a backport', () => {
  const text = code(read('sdk-backport.yml'));
  assert.match(text, /contains\(fromJSON\('\["OWNER","MEMBER","COLLABORATOR"\]'\), github\.event\.comment\.author_association\)/);
  assert.match(text, /github\.event\.pull_request\.merged/);
  assert.match(
    text,
    /case "\$role" in\n\s*admin\|maintain\|write\)[^\n]*;;\n\s*\*\)\n(?:(?!;;)[\s\S])*?\n\s*exit 1\n/,
    'anyone without write access must fail the run',
  );
});

// The backport's regenerate job runs code from the backport branch. A cache it saves
// would be restored by trusted workflows later, so its toolchain must not cache.
test('sdk-backport sets up the toolchain without caches', () => {
  const text = code(read('sdk-backport.yml'));
  const step = /uses: \.\/\.sdk-infra\/actions\/setup-sdk-toolchain\n\s+with:\n((?:\s{10}.*\n)+)/.exec(text)?.[1];
  assert.ok(step, 'the regenerate job uses setup-sdk-toolchain with inputs');
  assert.match(step, /cache: 'false'/);
});

// Only generated-paths are staged. A file the generator writes outside them (a path
// missing from the config, or a new file such as a per-tag example) would otherwise be
// left behind unstaged, and the backport would publish the source branch's copy.
test('sdk-backport fails the regeneration when it changes files outside generated-paths', () => {
  const text = code(read('sdk-backport.yml'));
  const staged = text.indexOf('git add -A -- "${existing[@]}"');
  assert.ok(staged > 0, 'the generated paths are staged');
  const after = text.slice(staged);
  const check = /stray=\$\(git status --porcelain --untracked-files=all[ |)]/.exec(after);
  assert.ok(check, 'after staging, the remaining working-tree changes are listed');
  assert.ok(check.index < after.indexOf('git commit -q -m "chore(gen)'), 'checked before the regeneration commit');
  assert.match(after.slice(check.index), /^\s+if \[ -n "\$stray" \]; then\n[^\n]*status failed [^\n]*generated-paths[^\n]*\n\s+exit 1/m);
});

test('setup-sdk-toolchain turns off every cache when cache is false', () => {
  const action = readFileSync(new URL('../actions/setup-sdk-toolchain/action.yml', import.meta.url), 'utf8');
  assert.match(action, /\n  cache:\n/, 'cache input');
  const uses = [...action.matchAll(/- (?:if: [^\n]*\n\s+)?uses: (actions\/setup-(?:node|go|java)|astral-sh\/setup-uv)@[^\n]*\n\s+with:\n((?:\s{8}.*\n)+)/g)];
  const byAction = Object.fromEntries(uses.map((m) => [m[1], m[2]]));
  assert.match(byAction['actions/setup-node'], /package-manager-cache: \$\{\{ inputs\.cache == 'true' \}\}/);
  assert.match(byAction['actions/setup-go'], /cache: \$\{\{ inputs\.cache == 'true' \}\}/);
  assert.match(byAction['actions/setup-java'], /cache: \$\{\{ inputs\.cache == 'true' && 'maven' \|\| '' \}\}/);
  assert.match(byAction['astral-sh/setup-uv'], /enable-cache: \$\{\{ inputs\.cache == 'true' && 'auto' \|\| 'false' \}\}/);
});

test('release failure analysis guards cannot be defeated by pipefail or pagination', () => {
  const text = code(read('sdk-release-failure-analysis.yml'));
  // Under pipefail, `grep -q` exiting early can SIGPIPE `git diff` and read a
  // .github/ change as "none", letting it through to the push.
  assert.doesNotMatch(text, /git diff[^\n|]*\|\s*grep -q/, 'path guards must not pipe git diff into grep -q');
  assert.match(text, /git diff --name-only "\$BASE_SHA" "\$sha" -- \.github\)/, 'publish must refuse .github/ changes');
  // gh pr list returns 30 PRs by default; an older open fix PR must still be found.
  const lists = text.match(/gh pr list[^\n]*/g) ?? [];
  assert.ok(lists.length >= 2, 'expected the analyse and publish open-PR checks');
  for (const l of lists) assert.match(l, /--limit \d{3,}/, `unpaginated: ${l}`);
  // The fix was written unattended from untrusted logs: a person must review it.
  const creates = text.match(/gh pr create[^\n]*/g) ?? [];
  assert.equal(creates.length, 1);
  assert.match(creates[0], /--draft/, 'fix PRs must be opened as drafts');
});

test('agent workflows read .github/sdk-agent.yml from a trusted ref before the agent runs', () => {
  const refs = {
    'sdk-agent-example-coverage.yml': /ref="origin\/\$\{BASE\}"/,
    'sdk-agent-pr-followup.yml': /--json baseRefName[^\n]*\n\s*ref="origin\/\$\{base\}"/,
    'sdk-release-failure-analysis.yml': /ref="\$GITHUB_SHA"/,
  };
  for (const [name, ref] of Object.entries(refs)) {
    const text = code(read(name));
    const resolveAt = text.indexOf('name: Resolve the agent settings');
    const agentAt = text.indexOf('name: Run Copilot CLI');
    assert.ok(resolveAt > 0 && resolveAt < agentAt, `${name}: settings must be resolved before the agent runs`);
    const step = text.slice(resolveAt, text.indexOf('\n      - name:', resolveAt + 1));
    assert.match(step, ref, `${name}: wrong ref for the config`);
    // From git, never the working tree, which the agent can edit.
    assert.match(step, /git show "\$\{ref\}:\.github\/sdk-agent\.yml"/, `${name}: read the config with git show`);
    assert.doesNotMatch(step, /(cat|yq[^|\n]*) \.github\/sdk-agent\.yml/, `${name}: must not read the working-tree copy`);
    // The verify settings reach the job only through the resolve step.
    assert.doesNotMatch(text, /^\s+VERIFY_(COMMANDS|ARTIFACTS): \$\{\{ inputs\./m, `${name}: job env must not bypass the resolve step`);
  }
});

test('sdk-infra helper checkouts default to the reusable workflow\'s own commit, not a moving tag', () => {
  // A caller pins `uses: camunda/sdk-infra/...@<sha>`; the helper scripts must come
  // from that same commit (camunda/sdk-infra#154). `job.workflow_sha` is the commit
  // of the reusable workflow that defines the job (github.workflow_sha is the caller's).
  let seen = 0;
  for (const name of all) {
    const text = code(read(name));
    for (const m of text.matchAll(/^\s+ref: \$\{\{ inputs\.sdk-infra-ref( \|\| job\.workflow_sha)? \}\}$/gm)) {
      seen++;
      assert.ok(m[1], `${name}: an sdk-infra checkout must fall back to job.workflow_sha`);
    }
    const input = text.match(/^      sdk-infra-ref:\n(?:        .*\n)*?        default: (.*)$/m);
    if (input) assert.equal(input[1], "''", `${name}: sdk-infra-ref must default to empty`);
  }
  assert.ok(seen >= 10, 'expected the sdk-infra helper checkouts');
});
