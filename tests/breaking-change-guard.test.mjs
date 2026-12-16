// Tests for sdk-breaking-change-guard.yml: its check step runs as written in the
// workflow against a real git history.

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
  ? execFileSync('yq', ['-r', '.jobs.breaking-change-guard.steps[] | select(.name == "Check for breaking change markers") | .run',
      path.join(ROOT, '.github/workflows/sdk-breaking-change-guard.yml')], { encoding: 'utf8' })
  : '';

// Runs the guard over commits with `messages` on top of a base commit.
function guard({ title = 'fix: retry on 503', messages = ['fix: retry on 503'] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'guard-'));
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const commit = (msg) => {
    writeFileSync(path.join(dir, 'f'), `${Math.random()}`);
    git('add', 'f');
    // From a file: a long message is too big for one argument.
    writeFileSync(path.join(dir, '.msg'), msg);
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-F', '.msg');
    return git('rev-parse', 'HEAD');
  };
  const base = commit('chore: init');
  let head = base;
  for (const m of messages) head = commit(m);
  const res = spawnSync('bash', ['-c', script], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, BASE_SHA: base, HEAD_SHA: head, TITLE: title },
  });
  rmSync(dir, { recursive: true, force: true });
  return { status: res.status, out: res.stdout + res.stderr };
}

describe('sdk-breaking-change-guard.yml', { skip: !hasYq && 'yq is not installed' }, () => {
  it('passes a PR with no breaking markers, including ! elsewhere in the text', () => {
    const r = guard({ title: 'fix: handle "!:" in names', messages: ['fix: x\n\nMentions feat!: in prose.\nNo BREAKING CHANGE: here.'] });
    assert.equal(r.status, 0, r.out);
  });

  it('fails on ! in the PR title', () => {
    for (const title of ['feat!: drop x', 'feat(gen)!: sync upstream spec']) {
      const r = guard({ title });
      assert.equal(r.status, 1, title);
      assert.match(r.out, /PR title .* marks a breaking change/);
    }
  });

  it('fails on ! in a commit header', () => {
    const r = guard({ messages: ['fix: a', 'refactor(core)!: rename client'] });
    assert.equal(r.status, 1);
    assert.match(r.out, /header: refactor\(core\)!: rename client/);
  });

  it('fails on a BREAKING CHANGE footer, in the forms the parser reads', () => {
    for (const footer of ['BREAKING CHANGE: x', 'Breaking Change: x', '* BREAKING-CHANGE: x']) {
      const r = guard({ messages: [`fix: x\n\n${footer}`] });
      assert.equal(r.status, 1, footer);
      assert.match(r.out, /BREAKING CHANGE footer/);
    }
  });

  it('reads scopes the way the release parser does, nested parentheses included', () => {
    const r = guard({ title: 'feat(api(v2))!: remove endpoint' });
    assert.equal(r.status, 1, r.out);
  });

  it('still finds a footer at the top of a long body under pipefail', () => {
    const body = Array.from({ length: 20000 }, (_, i) => `line ${i} ${'x'.repeat(60)}`).join('\n');
    const r = guard({ messages: [`fix: x\n\nBREAKING CHANGE: y\n${body}`] });
    assert.equal(r.status, 1, r.out.slice(0, 400));
  });
});
