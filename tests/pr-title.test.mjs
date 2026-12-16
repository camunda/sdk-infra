// Tests for the PR title checks in sdk-commitlint.yml. With squash commits headed by
// the PR title, the title is what semantic-release reads.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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
});
