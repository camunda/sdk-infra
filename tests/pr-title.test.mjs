// Tests for the PR title checks in sdk-commitlint.yml. With squash commits headed by
// the PR title, the title is what semantic-release reads.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hasYq = spawnSync('yq', ['--version']).status === 0;
const script = hasYq
  ? execFileSync('yq', ['-r', '.jobs.pr-title.steps[] | select(.name == "Check the PR title for CI-skip directives") | .run',
      path.join(ROOT, '.github/workflows/sdk-commitlint.yml')], { encoding: 'utf8' })
  : '';
const check = (title) => spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, TITLE: title } });

describe('sdk-commitlint.yml PR title', { skip: !hasYq && 'yq is not installed' }, () => {
  it('passes an ordinary title', () => {
    assert.equal(check('feat(gen)!: sync upstream spec').status, 0);
  });

  it('rejects CI-skip directives in any form', () => {
    for (const title of ['fix: x [skip ci]', 'fix: x [CI Skip]', 'fix: x [ no ci ]', 'fix: x [skip actions]', 'fix: x [actions skip]']) {
      const r = check(title);
      assert.equal(r.status, 1, title);
      assert.match(r.stdout, /CI-skip directive/);
    }
  });

  it("rejects a CI-skip directive in any of the PR's commits", () => {
    const commits = execFileSync('yq', ['-r', ".jobs.pr-title.steps[] | select(.name == \"Check the PR's commits for CI-skip directives\") | .run",
      path.join(ROOT, '.github/workflows/sdk-commitlint.yml')], { encoding: 'utf8' });
    const run = (messages) => {
      const dir = mkdtempSync(path.join(tmpdir(), 'pr-commits-'));
      const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
      git('init', '-q', '-b', 'main');
      const commit = (m) => { writeFileSync(path.join(dir, 'f'), `${Math.random()}`); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', m); return git('rev-parse', 'HEAD'); };
      const base = commit('chore: init');
      let head = base;
      for (const m of messages) head = commit(m);
      const res = spawnSync('bash', ['-c', commits], { cwd: dir, encoding: 'utf8', env: { ...process.env, BASE_SHA: base, HEAD_SHA: head } });
      rmSync(dir, { recursive: true, force: true });
      return res;
    };
    assert.equal(run(['fix: a', 'fix: b']).status, 0);
    const bad = run(['wip [skip ci]', 'fix: b']);
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /CI-skip directive/);
    assert.equal(run(['fix: a\n\nbody [CI Skip]']).status, 1);
    assert.equal(run(['fix: a\n\nbody\n\n\nskip-checks:true']).status, 1);
    assert.equal(run(['fix: a\n\nbody\n\n\nskip-checks: true']).status, 1);
  });
});
