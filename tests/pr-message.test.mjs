// Tests for the PR title and description check in sdk-commitlint.yml.
//
// With squash commits taken from the PR title and description, the description
// becomes the commit body semantic-release reads. The check's bash runs here as
// written in the workflow, with `gh` stubbed to report the PR's labels.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hasYq = spawnSync('yq', ['--version']).status === 0;
const script = hasYq
  ? execFileSync('yq', ['-r', '.jobs.pr-message.steps[] | select(.name == "Check the PR description") | .run',
      path.join(ROOT, '.github/workflows/sdk-commitlint.yml')], { encoding: 'utf8' })
  : '';

describe('sdk-commitlint.yml PR description check', { skip: !hasYq && 'yq is not installed' }, () => {
  let tmp;
  before(() => {
    tmp = mkdtempSync(path.join(tmpdir(), 'pr-message-'));
    mkdirSync(path.join(tmp, 'bin'));
    writeFileSync(path.join(tmp, 'bin', 'gh'), '#!/usr/bin/env bash\nprintf "%s\\n" $GH_STUB_LABELS\n', { mode: 0o755 });
  });
  after(() => rmSync(tmp, { recursive: true, force: true }));

  const check = ({ title = 'fix: retry on 503', body = '', labels = '' } = {}) => {
    const res = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${path.join(tmp, 'bin')}:${process.env.PATH}`, GH_STUB_LABELS: labels,
        TITLE: title, BODY: body, PR: '1', GITHUB_REPOSITORY: 'o/r' },
    });
    return { status: res.status, out: res.stdout + res.stderr };
  };

  it('passes an ordinary description', () => {
    assert.equal(check({ body: 'Retries the request.\n\nThis is not a BREAKING CHANGE: just prose.' }).status, 0);
  });

  it('rejects CI-skip directives in the title or description', () => {
    for (const msg of [{ body: 'Done [skip ci]' }, { body: 'x [CI Skip]' }, { title: 'fix: x [no ci]' }, { body: 'skip-checks: true' }]) {
      const r = check(msg);
      assert.equal(r.status, 1, JSON.stringify(msg));
      assert.match(r.out, /CI-skip directive/);
    }
  });

  it('rejects a breaking-change footer without the approval label, in every form the parser reads', () => {
    for (const body of ['BREAKING CHANGE: drops x', 'Breaking Change: drops x', '* BREAKING-CHANGE: drops x']) {
      const r = check({ body: `Changes.\n\n${body}` });
      assert.equal(r.status, 1, body);
      assert.match(r.out, /breaking-change footer/);
    }
  });

  it('accepts a breaking-change footer with the breaking-change-approved label', () => {
    const r = check({ body: 'BREAKING CHANGE: drops x', labels: 'agent-hold breaking-change-approved' });
    assert.equal(r.status, 0, r.out);
  });
});
