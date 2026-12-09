import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rewriteRefs, rewriteTree } from '../.github/scripts/sdk-infra-refs.mjs';

const SHA = 'a05f3fa0123456789abcdef0123456789abcdef0';
const OLD = 'ab93aa19805ca346b8b653f8cb691508886ca24b';

test('pins floating and outdated sdk-infra refs to the sha, labelled', () => {
  const input = [
    'jobs:',
    '  gate:',
    '    uses: camunda/sdk-infra/.github/workflows/sdk-security-gate.yml@v1',
    '  guard:',
    `    uses: camunda/sdk-infra/.github/workflows/sdk-spec-ref-guard.yml@${OLD} # v1.19.0`,
    '    steps:',
    '      - uses: camunda/sdk-infra/actions/start-camunda@v1',
    `      - uses: "camunda/sdk-infra/actions/stop-camunda@${OLD}" # v1.19.0`,
  ].join('\n');
  const { text, changed } = rewriteRefs(input, SHA, 'v1');
  assert.equal(changed, 4);
  assert.deepEqual(text.split('\n').slice(2), [
    `    uses: camunda/sdk-infra/.github/workflows/sdk-security-gate.yml@${SHA} # v1`,
    '  guard:',
    `    uses: camunda/sdk-infra/.github/workflows/sdk-spec-ref-guard.yml@${SHA} # v1`,
    '    steps:',
    `      - uses: camunda/sdk-infra/actions/start-camunda@${SHA} # v1`,
    `      - uses: "camunda/sdk-infra/actions/stop-camunda@${SHA}" # v1`,
  ]);
});

test('leaves other actions, local refs and non-uses mentions alone', () => {
  const input = [
    `      - uses: actions/checkout@${OLD} # v6.1.0`,
    '      - uses: ./.github/actions/codegen-setup',
    '        with:',
    '          repository: camunda/sdk-infra',
    '          ref: v1',
    '      - run: echo "uses: camunda/sdk-infra/actions/x@v1"',
    '    # uses: camunda/sdk-infra/actions/start-camunda@v1',
  ].join('\n');
  assert.deepEqual(rewriteRefs(input, SHA, 'v1'), { text: input, changed: 0 });
});

test('leaves uses: text inside block scalars alone', () => {
  const input = [
    '      - run: |',
    '          cat > ci.yml <<YAML',
    '          uses: camunda/sdk-infra/.github/workflows/sdk-commitlint.yml@v1',
    '          YAML',
    '      - uses: actions/github-script@x # v1',
    '        with:',
    '          script: >-',
    '            uses: camunda/sdk-infra/actions/start-camunda@v1',
    '',
    '            more',
    '      - uses: camunda/sdk-infra/actions/stop-camunda@v1',
  ].join('\n');
  const { text, changed } = rewriteRefs(input, SHA, 'v1');
  assert.equal(changed, 1);
  const lines = text.split('\n');
  assert.equal(lines[2], input.split('\n')[2]);
  assert.equal(lines[7], input.split('\n')[7]);
  assert.equal(lines[10], `      - uses: camunda/sdk-infra/actions/stop-camunda@${SHA} # v1`);
});

test('rewrites refs with trailing whitespace', () => {
  const { text, changed } = rewriteRefs('      - uses: camunda/sdk-infra/actions/start-camunda@v1  ', SHA, 'v1');
  assert.equal(changed, 1);
  assert.equal(text, `      - uses: camunda/sdk-infra/actions/start-camunda@${SHA} # v1`);
});

test('a sibling key ends a block scalar opened on a list item', () => {
  const input = [
    '      - name: |',
    '          Start the stack',
    '        uses: camunda/sdk-infra/actions/start-camunda@v1',
    '      -   run: |',
    '            uses: camunda/sdk-infra/actions/x@v1',
    '          uses: camunda/sdk-infra/actions/stop-camunda@v1',
  ].join('\n');
  const lines = rewriteRefs(input, SHA, 'v1').text.split('\n');
  assert.equal(lines[2], `        uses: camunda/sdk-infra/actions/start-camunda@${SHA} # v1`);
  assert.equal(lines[4], input.split('\n')[4]);
  assert.equal(lines[5], `          uses: camunda/sdk-infra/actions/stop-camunda@${SHA} # v1`);
});

test('is idempotent and keeps CRLF line endings', () => {
  const pinned = `    uses: camunda/sdk-infra/.github/workflows/sdk-commitlint.yml@${SHA} # v1\r\n`;
  assert.deepEqual(rewriteRefs(pinned, SHA, 'v1'), { text: pinned, changed: 0 });
  const floating = '    uses: camunda/sdk-infra/.github/workflows/sdk-commitlint.yml@v1\r\nnext: x\r\n';
  assert.equal(
    rewriteRefs(floating, SHA, 'v1').text,
    `    uses: camunda/sdk-infra/.github/workflows/sdk-commitlint.yml@${SHA} # v1\r\nnext: x\r\n`,
  );
});

test('refuses anything but a full commit sha', () => {
  assert.throws(() => rewriteRefs('', 'v1', 'v1'), /full 40-character/);
  assert.throws(() => rewriteRefs('', SHA.slice(0, 7), 'v1'), /full 40-character/);
});

test('rewriteTree updates yaml under .github and reports the changed files', () => {
  const root = mkdtempSync(join(tmpdir(), 'sdk-infra-refs-'));
  mkdirSync(join(root, '.github/workflows'), { recursive: true });
  mkdirSync(join(root, '.github/actions/setup'), { recursive: true });
  mkdirSync(join(root, 'src'), { recursive: true });
  const ref = '    uses: camunda/sdk-infra/.github/workflows/sdk-commitlint.yml@v1\n';
  writeFileSync(join(root, '.github/workflows/ci.yml'), ref);
  writeFileSync(join(root, '.github/workflows/other.yaml'), 'on: push\n');
  writeFileSync(join(root, '.github/actions/setup/action.yml'), '    - uses: camunda/sdk-infra/actions/setup-sdk-toolchain@v1\n');
  writeFileSync(join(root, 'src/notes.yml'), ref);

  assert.deepEqual(rewriteTree(root, SHA, 'v1'), ['.github/actions/setup/action.yml', '.github/workflows/ci.yml']);
  assert.match(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8'), new RegExp(`@${SHA} # v1`));
  assert.equal(readFileSync(join(root, 'src/notes.yml'), 'utf8'), ref);
  assert.deepEqual(rewriteTree(root, SHA, 'v1'), []);
});

test('rewriteTree does not follow symlinks out of .github', () => {
  const root = mkdtempSync(join(tmpdir(), 'sdk-infra-refs-'));
  mkdirSync(join(root, '.github/workflows'), { recursive: true });
  mkdirSync(join(root, 'src/wf'), { recursive: true });
  const ref = '    uses: camunda/sdk-infra/.github/workflows/sdk-commitlint.yml@v1\n';
  writeFileSync(join(root, 'src/notes.yml'), ref);
  writeFileSync(join(root, 'src/wf/ci.yml'), ref);
  symlinkSync('../../src/notes.yml', join(root, '.github/workflows/linked.yml'));
  symlinkSync('../src/wf', join(root, '.github/linked-dir'));

  assert.deepEqual(rewriteTree(root, SHA, 'v1'), []);
  assert.equal(readFileSync(join(root, 'src/notes.yml'), 'utf8'), ref);
  assert.equal(readFileSync(join(root, 'src/wf/ci.yml'), 'utf8'), ref);
});

test('rewriteTree does nothing when .github itself is a symlink', () => {
  const root = mkdtempSync(join(tmpdir(), 'sdk-infra-refs-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  const ref = '    uses: camunda/sdk-infra/.github/workflows/sdk-commitlint.yml@v1\n';
  writeFileSync(join(root, 'src/notes.yml'), ref);
  symlinkSync('src', join(root, '.github'));

  assert.deepEqual(rewriteTree(root, SHA, 'v1'), []);
  assert.equal(readFileSync(join(root, 'src/notes.yml'), 'utf8'), ref);
});
