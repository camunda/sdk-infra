#!/usr/bin/env node
// Pin every `uses: camunda/sdk-infra/...@<ref>` in a repo's .github/ to one commit.
//
// The SDK repos consume sdk-infra's reusable workflows and composite actions at the
// moving `v1` tag. The org requires actions to be pinned to a full commit SHA, and
// Renovate cannot track a moving tag (it reads `@v1` as "the latest 1.x" and pins
// an old release), so sdk-infra-ref-update.yml uses this script to open its own PRs.
//
//   node sdk-infra-refs.mjs --sha <40-hex sha> [--label v1] <repo-root>
//     Rewrites .github/**/*.y{a,}ml in place and prints each changed path.

import { lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

// Only `uses:` lines, so mentions in `run:` scripts, inputs and comments stay put.
const USES = /^(\s*(?:-\s+)?uses:\s*)(["']?)(camunda\/sdk-infra\/[^@\s"'#]+)@[^\s"'#]+\2(?:\s+#.*)?\s*$/i;
// A key whose value is a block scalar (`run: |`, `script: >-`, ...). Its content is
// every following line indented deeper than the key, plus blank lines. Group 1 runs
// up to the key, so on a `- key: |` item it covers the dash and its spaces too.
const BLOCK = /^(\s*(?:-\s+)?)[^\s#][^:#]*:\s*[|>][0-9+-]*\s*(?:#.*)?$/;

export function rewriteRefs(text, sha, label) {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`expected a full 40-character commit sha, got "${sha}"`);
  let changed = 0;
  let blockIndent = -1;
  const lines = text.split('\n').map((line) => {
    const cr = line.endsWith('\r') ? '\r' : '';
    const body = cr ? line.slice(0, -1) : line;
    if (blockIndent >= 0) {
      if (body.trim() === '' || body.search(/\S/) > blockIndent) return line;
      blockIndent = -1;
    }
    const block = BLOCK.exec(body);
    if (block) {
      // The key's column, so a sibling key on the same item ends the block.
      blockIndent = block[1].length;
      return line;
    }
    const m = USES.exec(body);
    if (!m) return line;
    const next = `${m[1]}${m[2]}${m[3]}@${sha}${m[2]} # ${label}`;
    if (next === body) return line;
    changed += 1;
    return next + cr;
  });
  return { text: lines.join('\n'), changed };
}

function yamlFiles(dir) {
  let out = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    // Dirent types come from lstat, so a symlink is neither: it is skipped, and a
    // link cannot redirect the write (or the walk) outside .github/.
    if (e.isDirectory()) out = out.concat(yamlFiles(p));
    else if (e.isFile() && /\.ya?ml$/.test(e.name)) out.push(p);
  }
  return out;
}

export function rewriteTree(root, sha, label) {
  const changed = [];
  const github = join(root, '.github');
  // readdirSync follows a symlinked .github, so check the root entry itself too.
  let stat;
  try {
    stat = lstatSync(github);
  } catch {
    return changed;
  }
  if (!stat.isDirectory()) return changed;
  for (const file of yamlFiles(github).sort()) {
    const before = readFileSync(file, 'utf8');
    const { text, changed: n } = rewriteRefs(before, sha, label);
    if (!n) continue;
    writeFileSync(file, text);
    changed.push(relative(root, file));
  }
  return changed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const opt = (name, fallback) => {
    const i = args.indexOf(name);
    if (i === -1) return fallback;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const sha = opt('--sha');
  const label = opt('--label', 'v1');
  if (!sha || args.length !== 1) {
    console.error('usage: sdk-infra-refs.mjs --sha <sha> [--label v1] <repo-root>');
    process.exit(2);
  }
  try {
    for (const f of rewriteTree(args[0], sha, label)) console.log(f);
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exit(2);
  }
}
