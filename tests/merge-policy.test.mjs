// Tests for the merge-policy gate in sdk-agent-auto-merge.yml.
//
// A spec-sync PR's title becomes the squash commit that decides the release, so the
// gate that keeps a `feat` off a stable branch, and any breaking change off every
// branch, without a human is run here exactly as the workflow defines it.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hasYq = spawnSync('yq', ['--version']).status === 0;

const fn = hasYq
  ? (() => {
      const run = execFileSync('yq', ['-r', '.jobs.auto-merge.steps[] | select(.name == "Queue or withdraw each pull request") | .run',
        path.join(ROOT, '.github/workflows/sdk-agent-auto-merge.yml')], { encoding: 'utf8' });
      const m = /^policy_reason\(\) \{[\s\S]*?^\}$/m.exec(run);
      assert.ok(m, 'policy_reason is defined in the workflow');
      return m[0];
    })()
  : '';

const POLICY = 'stable/*: chore fix\nmain: chore fix feat\n';

function reason({ base, title, body = '', policy = POLICY, method = 'squash', queued = '' }) {
  return execFileSync('bash', ['-c', `${fn}\npolicy_reason "$1" "$2" "$3" "$4"`, 'x', base, title, body, queued], {
    encoding: 'utf8',
    env: { ...process.env, MERGE_POLICY: policy, MERGE_METHOD: method },
  });
}

describe('auto-merge merge policy', { skip: !hasYq && 'yq is not installed' }, () => {
  it('lets listed types merge into a matching base', () => {
    assert.equal(reason({ base: 'stable/10', title: 'fix(gen): sync upstream spec' }), '');
    assert.equal(reason({ base: 'stable/10', title: 'chore(gen): sync upstream spec' }), '');
    assert.equal(reason({ base: 'main', title: 'feat(gen): sync upstream spec (+2 operations)' }), '');
  });

  it('holds a type the matching rule does not list', () => {
    assert.match(reason({ base: 'stable/10', title: 'feat(gen): sync upstream spec' }), /a `feat` pull request into `stable\/10` needs a human \(allowed there: chore fix\)/);
  });

  it('holds an untyped title under a matching rule', () => {
    assert.match(reason({ base: 'main', title: 'Sync upstream spec' }), /`untyped`/);
  });

  it('applies the first matching rule', () => {
    assert.equal(reason({ base: 'stable/9', title: 'feat: x', policy: 'stable/9: feat\nstable/*: fix' }), '');
  });

  it('leaves a base no rule matches unrestricted, and an empty policy disables the check', () => {
    assert.equal(reason({ base: 'release/1', title: 'feat: x' }), '');
    assert.equal(reason({ base: 'stable/10', title: 'feat: x', policy: '' }), '');
  });

  it('reads breaking titles with the release parser\'s scope syntax', () => {
    assert.match(reason({ base: 'main', title: 'feat(api(v2))!: remove endpoint', policy: '' }), /title marks a breaking change/);
    assert.equal(reason({ base: 'stable/10', title: 'fix(api(v2)): keep endpoint' }), '');
  });

  it('holds a breaking change unless the rule for its base lists the type with `!`', () => {
    assert.match(reason({ base: 'main', title: 'feat(gen)!: sync upstream spec' }),
      /a `feat!` pull request into `main` needs a human \(allowed there: chore fix feat\)/);
    // No policy, or no rule for the base: still never unattended.
    assert.match(reason({ base: 'main', title: 'feat(gen)!: sync upstream spec', policy: '' }), /title marks a breaking change/);
    assert.match(reason({ base: 'next', title: 'feat!: x' }), /title marks a breaking change/);
    const body = 'Breaking:\n- GET /x: operation removed\n\nBREAKING CHANGE: the upstream spec removes 1 part(s).';
    assert.match(reason({ base: 'main', title: 'feat(gen): sync upstream spec', body, policy: '' }), /breaking-change footer/);
  });

  it('lets a breaking change merge where its rule lists the type with `!`', () => {
    const policy = 'stable/*: chore fix\nmain: chore fix feat feat!\n';
    assert.equal(reason({ base: 'main', title: 'feat(gen)!: sync upstream spec', policy }), '');
    assert.equal(reason({ base: 'main', title: 'feat!: x', policy }), '');
    // Only the listed type, and only on its base.
    assert.match(reason({ base: 'main', title: 'fix(gen)!: x', policy }), /a `fix!` pull request into `main` needs a human/);
    assert.match(reason({ base: 'stable/10', title: 'feat(gen)!: sync upstream spec', policy }), /a `feat!` pull request into `stable\/10`/);
    // The plain type does not imply the breaking one, nor the reverse.
    assert.match(reason({ base: 'main', title: 'feat!: x', policy: 'main: feat\n' }), /`feat!`/);
    assert.match(reason({ base: 'main', title: 'feat: x', policy: 'main: feat!\n' }), /a `feat` pull request/);
    // A greedy scope must not swallow the `!` when the subject has its own `):`.
    assert.match(reason({ base: 'main', title: 'feat(gen)!: remove endpoint (obsolete): update client', policy: 'main: feat\n' }),
      /a `feat!` pull request/);
    // A footer still never merges unattended.
    assert.match(reason({ base: 'main', title: 'feat!: x', body: 'BREAKING CHANGE: y', policy }), /breaking-change footer/);
  });

  it('needs squash merges when a policy is set, since other methods keep every commit', () => {
    assert.match(reason({ base: 'main', title: 'chore: x', method: 'merge' }), /needs merge-method `squash`, not `merge`/);
    assert.match(reason({ base: 'main', title: 'chore: x', method: 'rebase' }), /not `rebase`/);
    assert.equal(reason({ base: 'main', title: 'chore: x', method: 'rebase', policy: '' }), '');
  });

  it('reads breaking-change footers as the commit parser does', () => {
    for (const body of ['Breaking Change: removed API', '* BREAKING CHANGE: removed API', '  breaking-change: x', '| BREAKING CHANGE x']) {
      assert.match(reason({ base: 'main', title: 'fix: x', body, policy: '' }), /breaking-change footer/, body);
    }
  });

  it('withdraws a request queued with a method other than the configured one', () => {
    assert.match(reason({ base: 'stable/10', title: 'chore: x', queued: 'REBASE' }), /queued to merge with `rebase`, not `squash`/);
    assert.match(reason({ base: 'stable/10', title: 'chore: x', queued: 'MERGE' }), /`merge`/);
    assert.equal(reason({ base: 'stable/10', title: 'chore: x', queued: 'SQUASH' }), '');
  });

  it('does not read prose mentioning breaking changes as a footer', () => {
    assert.equal(reason({ base: 'main', title: 'fix: x', body: 'No BREAKING CHANGE: here, just prose.' }), '');
  });

  it('judges the commit message a squash request was queued with', () => {
    const run = execFileSync('yq', ['-r', '.jobs.auto-merge.steps[] | select(.name == "Queue or withdraw each pull request") | .run',
      path.join(ROOT, '.github/workflows/sdk-agent-auto-merge.yml')], { encoding: 'utf8' });
    // The check that reads the queued message, as written, with its pr.json input.
    const block = /^ {0,2}# A queued squash request carries[\s\S]*?^ {0,2}fi$/m.exec(run.replace(/^ {12}/gm, ''));
    assert.ok(block, 'stored-message check is in the workflow');
    const check = (autoMergeRequest, policy = POLICY) => {
      const pr = JSON.stringify({ baseRefName: 'stable/10', title: 'chore(gen): sync', body: '', autoMergeRequest });
      return execFileSync('bash', ['-c', `${fn}\nf() {\n${block[0]}\n}\nprintf '%s' "$1" > /tmp/pr.json\npr=7 f`, 'x', pr], {
        encoding: 'utf8', env: { ...process.env, MERGE_POLICY: policy, MERGE_METHOD: 'squash' },
      });
    };
    // A headline queued before the title changed is withdrawn, so it is re-queued
    // under the current title rather than merging under its old type.
    assert.match(check({ mergeMethod: 'SQUASH', commitHeadline: 'feat(gen): sync', commitBody: '' }),
      /queued headline `feat\(gen\): sync` no longer matches the title/);
    assert.match(check({ mergeMethod: 'SQUASH', commitHeadline: 'chore(gen): sync', commitBody: '' }, ''), /^$/);
    assert.equal(check({ mergeMethod: 'SQUASH', commitHeadline: 'chore(gen): sync (#7)', commitBody: '' }), '');
    assert.match(check({ mergeMethod: 'SQUASH', commitHeadline: '', commitBody: '' }), /queued headline `` no longer matches/);
    // A merge commit's headline is never the title; only squash headlines are compared.
    assert.doesNotMatch(check({ mergeMethod: 'MERGE', commitHeadline: 'Merge pull request #7', commitBody: '' }, ''), /queued headline/);
    assert.match(check({ mergeMethod: 'SQUASH', commitHeadline: 'chore(gen): sync', commitBody: 'BREAKING CHANGE: x' }), /breaking-change footer/);
    assert.equal(check({ mergeMethod: 'SQUASH', commitHeadline: 'chore(gen): sync', commitBody: '' }), '');
    assert.equal(check(null), '');
    // Without a policy a breaking change is still never merged unattended.
    assert.match(check({ mergeMethod: 'SQUASH', commitHeadline: 'chore(gen): sync', commitBody: 'BREAKING CHANGE: x' }, ''), /breaking-change footer/);
  });

  it('queues auto-merge pinned to the head commit it judged', () => {
    const run = execFileSync('yq', ['-r', '.jobs.auto-merge.steps[] | select(.name == "Queue or withdraw each pull request") | .run',
      path.join(ROOT, '.github/workflows/sdk-agent-auto-merge.yml')], { encoding: 'utf8' });
    const queue = run.split('\n').findIndex((l) => /gh pr merge "\$pr" .*\$merge_flags/.test(l));
    assert.ok(queue >= 0);
    assert.match(run.split('\n').slice(queue, queue + 3).join('\n'), /--match-head-commit "\$\(jq -r \.headRefOid \/tmp\/pr\.json\)"/);
  });

  it('withdraws a PR whose commit messages contain a CI-skip directive', () => {
    const run = execFileSync('yq', ['-r', '.jobs.auto-merge.steps[] | select(.name == "Queue or withdraw each pull request") | .run',
      path.join(ROOT, '.github/workflows/sdk-agent-auto-merge.yml')], { encoding: 'utf8' });
    const block = /^ *# The squash body is the commits' messages[\s\S]*?keeps it' "\$MERGE_METHOD"\n *return\n *fi$/m.exec(run);
    assert.ok(block, 'commit-message check is in the workflow');
    const check = (commits, method = 'squash') => execFileSync('bash', ['-c', `f() {\n${block[0]}\n}\nprintf '%s' "$1" > /tmp/pr.json\nf`, 'x', JSON.stringify({ commits })], { encoding: 'utf8', env: { ...process.env, MERGE_METHOD: method } });
    assert.match(check([{ messageHeadline: 'wip', messageBody: 'later [skip ci]' }]), /CI-skip directive/);
    for (const t of ['skip-checks:true', 'skip-checks: true']) {
      assert.match(check([{ messageHeadline: 'fix: x', messageBody: `body\n\n\n${t}` }]), /CI-skip directive/, t);
    }
    assert.match(check([{ messageHeadline: 'fix: x', messageBody: 'body\n\nBREAKING CHANGE: y' }]), /breaking-change footer/);
    assert.equal(check([{ messageHeadline: 'fix: x', messageBody: '' }]), '');
    // A merge or rebase keeps commit headers; a squash keeps only the checked title.
    const bang = [{ messageHeadline: 'fix: a', messageBody: '' }, { messageHeadline: 'feat(api(v2))!: remove API', messageBody: '' }];
    assert.match(check(bang, 'merge'), /commit header marks a breaking change, and merge-method `merge`/);
    assert.match(check(bang, 'rebase'), /`rebase`/);
    assert.equal(check(bang, 'squash'), '');
    // gh stops at 100 commits, so a PR that reaches the limit is never judged clean.
    const many = Array.from({ length: 100 }, (_, i) => ({ messageHeadline: `fix: ${i}`, messageBody: '' }));
    assert.match(check(many), /more commits than a single page reports/);
    assert.equal(check(many.slice(0, 99)), '');
  });
});
