// Tests for actions/start-camunda/dockerhub-login.sh (camunda/sdk-infra#168).
//
// The script runs against a stub `docker` on PATH, so whether it would log in
// and what it reports can be checked without touching Docker.
//
// Uses node:test (zero dependencies). Run with: node --test tests/

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../actions/start-camunda/dockerhub-login.sh');

let dir;
let log;
let output;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'dockerhub-login-'));
  log = path.join(dir, 'log');
  output = path.join(dir, 'output');
  mkdirSync(path.join(dir, 'bin'));
  const docker = path.join(dir, 'bin', 'docker');
  writeFileSync(
    docker,
    `#!/usr/bin/env bash
case "$1" in
  info) [ -z "\${STUB_INFO_FAILS:-}" ] || exit 1; echo "\${STUB_MIRRORS:-null}" ;;
  login) echo "login $* stdin=$(cat)" >> "${log}"; [ -z "\${STUB_LOGIN_FAILS:-}" ] ;;
esac
`,
  );
  chmodSync(docker, 0o755);
});

function run(env = {}) {
  writeFileSync(output, '');
  const r = spawnSync('bash', [script], {
    encoding: 'utf8',
    env: {
      PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
      GITHUB_OUTPUT: output,
      VAULT_ADDR_SET: 'true',
      IMPORT_OUTCOME: 'success',
      DOCKERHUB_USERNAME: 'camunda-ci',
      DOCKERHUB_TOKEN: 's3cret',
      ...env,
    },
  });
  assert.equal(r.status, 0, r.stderr);
  return {
    stdout: r.stdout,
    loggedIn: readFileSync(output, 'utf8').trim(),
    logins: existsSync(log) ? readFileSync(log, 'utf8').trim() : '',
  };
}

describe('dockerhub-login.sh', () => {
  it('logs in with the token on stdin', () => {
    for (const mirrors of ['null', '[]']) {
      const r = run({ STUB_MIRRORS: mirrors });
      assert.equal(r.loggedIn, 'logged-in=true');
    }
    const { logins } = run();
    assert.match(logins, /^login login --username camunda-ci --password-stdin stdin=s3cret$/m);
  });

  for (const [why, env] of [
    ['no vault-addr was passed', { VAULT_ADDR_SET: 'false' }],
    ['the Vault step failed', { IMPORT_OUTCOME: 'failure' }],
    ['Vault returned no token', { DOCKERHUB_TOKEN: '' }],
    ['the daemon already uses a mirror', { STUB_MIRRORS: '["https://mirror.gcr.io/"]' }],
    ['the daemon mirrors cannot be read', { STUB_INFO_FAILS: '1' }],
  ]) {
    it(`does not log in when ${why}`, () => {
      const r = run(env);
      assert.equal(r.loggedIn, 'logged-in=false');
      assert.equal(r.logins, '');
    });
  }

  it('reports a failed login as not logged in', () => {
    const r = run({ STUB_LOGIN_FAILS: '1' });
    assert.equal(r.loggedIn, 'logged-in=false');
    assert.match(r.stdout, /::warning::docker login failed/);
  });
});
