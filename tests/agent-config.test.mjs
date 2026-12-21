import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { envFile, resolve, validate } from '../scripts/agent-config.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/agent-config.mjs', import.meta.url));
const CONFIG = {
  language: 'python',
  'verify-commands': 'make lint\nmake test\n',
  'verify-artifacts': 'uv.lock\n',
  'spec-refresh-commands': 'make bundle-spec\n',
  'spec-refresh-artifacts': 'external-spec/bundled/**\n',
};

test('validate accepts a full config and no config at all', () => {
  assert.deepEqual(validate(CONFIG), []);
  assert.deepEqual(validate(null), []);
});

test('validate rejects unknown keys, non-strings, unknown languages and empty commands', () => {
  assert.match(validate({ 'verify-command': 'x' }).join(), /unknown key "verify-command"/);
  assert.match(validate({ 'verify-commands': ['make test'] }).join(), /"verify-commands" must be a string/);
  assert.match(validate({ language: 'kotlin' }).join(), /"language" must be one of/);
  assert.match(validate({ 'verify-commands': '  \n' }).join(), /"verify-commands" is empty/);
  assert.match(validate(['x']).join(), /must be a mapping/);
  assert.match(
    validate({ 'verify-commands': 'x', 'spec-refresh-artifacts': 'external-spec/**' }).join(),
    /"spec-refresh-artifacts" needs "spec-refresh-commands"/,
  );
  assert.match(
    validate({ 'spec-refresh-commands': 'x', 'spec-review-artifacts': 'external-spec/proto/**' }).join(),
    /"spec-review-artifacts" needs "spec-refresh-artifacts"/,
  );
  assert.deepEqual(validate({
    'spec-refresh-commands': 'x', 'spec-refresh-artifacts': 'external-spec/**', 'spec-review-artifacts': 'external-spec/proto/**',
  }), []);
});

test('refresh artifacts are allowed only when refresh commands run', () => {
  // Even if validation were bypassed: no refresh command, no licence to change the spec.
  const r = resolve({ config: { language: 'go', 'verify-commands': 'make check', 'spec-refresh-commands': ' \n', 'spec-refresh-artifacts': 'external-spec/**' }, specRefresh: true });
  assert.equal(r.verifyCommands, 'make check');
  assert.equal(r.verifyArtifacts, '');
});

test('without inputs the config supplies everything, and only coverage refreshes the spec', () => {
  const plain = resolve({ config: CONFIG });
  assert.deepEqual(
    { ...plain, errors: plain.errors.length },
    { language: 'python', verifyCommands: 'make lint\nmake test', verifyArtifacts: 'uv.lock', source: '.github/sdk-agent.yml', errors: 0 },
  );
  const coverage = resolve({ config: CONFIG, specRefresh: true });
  assert.equal(coverage.verifyCommands, 'make bundle-spec\nmake lint\nmake test');
  assert.equal(coverage.verifyArtifacts, 'uv.lock\nexternal-spec/bundled/**');
});

test("a caller's verify inputs are taken as a unit and never mixed with the config", () => {
  const r = resolve({ config: CONFIG, inputs: { verifyCommands: 'npm test', verifyArtifacts: '' }, specRefresh: true });
  assert.equal(r.source, 'inputs');
  assert.equal(r.verifyCommands, 'npm test');
  assert.equal(r.verifyArtifacts, '', "the config's artifacts must not widen the caller's allow-list");
  assert.equal(r.language, 'python', 'language falls back on its own');
  assert.equal(resolve({ config: CONFIG, inputs: { language: 'go' } }).language, 'go');
});

test('a setting missing from both inputs and config is an error', () => {
  assert.match(resolve({ config: null }).errors.join(), /no language.*|no verify commands/);
  assert.equal(resolve({ config: null }).errors.length, 2);
  assert.match(resolve({ config: null, inputs: { language: 'js; rm -rf /', verifyCommands: 'x' } }).errors.join(), /unknown language/);
});

test('envFile writes multi-line values with a delimiter they cannot contain', () => {
  assert.equal(envFile({ A: 'x\ny' }, 'EOF_1'), 'A<<EOF_1\nx\ny\nEOF_1\n');
  assert.throws(() => envFile({ A: 'a\nEOF_1\nB=evil' }, 'EOF_1'), /contains the delimiter/);
});

test('the CLI writes the settings to GITHUB_ENV and GITHUB_OUTPUT, and fails on a bad config', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-config-'));
  const cfg = join(dir, 'cfg.json');
  const ghEnv = join(dir, 'env');
  const ghOut = join(dir, 'out');
  writeFileSync(cfg, JSON.stringify(CONFIG));
  writeFileSync(ghEnv, '');
  writeFileSync(ghOut, '');
  const run = (args, env = {}) =>
    spawnSync(process.execPath, [SCRIPT, 'resolve', '--config', cfg, ...args], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, GITHUB_ENV: ghEnv, GITHUB_OUTPUT: ghOut, ...env },
    });
  const ok = run(['--spec-refresh']);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(readFileSync(ghOut, 'utf8'), 'language=python\n');
  assert.match(readFileSync(ghEnv, 'utf8'), /^VERIFY_COMMANDS<<(EOF_[0-9a-f]+)\nmake bundle-spec\nmake lint\nmake test\n\1$/m);

  writeFileSync(cfg, JSON.stringify({ language: 'python', verify: 'x' }));
  const bad = run([]);
  assert.equal(bad.status, 2);
  assert.match(bad.stdout, /::error::\.github\/sdk-agent\.yml: unknown key "verify"/);

  writeFileSync(cfg, 'null');
  assert.equal(run([], { INPUT_LANGUAGE: 'js', INPUT_VERIFY_COMMANDS: 'npm test' }).status, 0, 'no file is fine when the inputs are passed');
  assert.equal(run([]).status, 2, 'no file and no inputs fails');
});
