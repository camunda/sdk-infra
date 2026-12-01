import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Every workflow and action must read the camunda-sdk-automation App credentials
// from the one Vault path the SDK repos' Vault roles can read (moved in #41). A
// stale copy fails only at runtime, when the Vault login is denied, and it has
// slipped in twice by copying an older workflow.

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_SECRET = 'secret/data/products/agentic-experience/github.com/apps/camunda/camunda-sdk-automation';

function* yamlFiles(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* yamlFiles(path);
    else if (/\.ya?ml$/.test(name)) yield path;
  }
}

test('the camunda-sdk-automation credentials are read from one Vault path', () => {
  const offenders = [];
  for (const dir of ['.github/workflows', 'actions']) {
    for (const file of yamlFiles(join(ROOT, dir))) {
      readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        const m = /(secret\/data\/\S*\/camunda-sdk-automation)\b/.exec(line);
        if (m && m[1] !== APP_SECRET) offenders.push(`${file.slice(ROOT.length)}:${i + 1} ${m[1]}`);
      });
    }
  }
  assert.deepEqual(offenders, [], `expected ${APP_SECRET}:\n${offenders.join('\n')}`);
});
