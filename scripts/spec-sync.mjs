#!/usr/bin/env node
// Rules for sdk-spec-sync.yml: which files a spec sync may change, and whether the
// commits it is about to push keep to them.
//
// The configuration comes from the base branch: `.github/sdk-agent.yml` gives the
// spec-refresh commands and the files they write, `.github/backport.yml` the
// generated paths and the command that regenerates them. The workflow converts both
// to JSON with `yq`, so this script needs no YAML parser.
//
//   node spec-sync.mjs config --agent agent.json --backport backport.json
//     Prints { language, refresh, regenerate, generatedPaths, artifacts, reviewArtifacts }
//     as JSON.
//     Exits 2 when a setting is missing.
//   node spec-sync.mjs outside --config cfg.json --changed files.txt
//     Prints the NUL-separated changed files that are neither generated paths nor
//     spec artifacts. Always exits 0.
//   node spec-sync.mjs review --config cfg.json --from <ref> --to <ref>
//     Prints, one per line, the files changed between the two refs that match
//     reviewArtifacts: spec files the classifier cannot read. Run from the repo.
//   node spec-sync.mjs verify --config cfg.json --base <ref> --start <sha> --sha <sha>
//     Exits 1 unless every commit in start..sha that is not on <base> either changes
//     only generated paths and spec artifacts, or merges a commit on <base> and holds,
//     everywhere else, exactly git's clean merge of its two parents. Run from the repo.

import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isGenerated, matchGlob } from './backport-config.mjs';

const lines = (s) => String(s ?? '').split('\n').map((l) => l.trim()).filter(Boolean);

/** The settings a spec sync runs with, and the problems that stop it. */
export function config({ agent, backport }) {
  const a = agent ?? {};
  const b = backport ?? {};
  const cfg = {
    language: a.language ?? b.language ?? '',
    refresh: a['spec-refresh-commands'] ?? '',
    regenerate: b.regenerate ?? '',
    generatedPaths: Array.isArray(b['generated-paths']) ? b['generated-paths'] : [],
    artifacts: lines(a['spec-refresh-artifacts']),
    reviewArtifacts: lines(a['spec-review-artifacts']),
  };
  const errors = [];
  if (!cfg.refresh.trim()) errors.push('spec-refresh-commands is not set in .github/sdk-agent.yml');
  if (!cfg.artifacts.length) errors.push('spec-refresh-artifacts is not set in .github/sdk-agent.yml');
  if (!cfg.generatedPaths.length) errors.push('generated-paths is not set in .github/backport.yml');
  if (!cfg.regenerate.trim()) errors.push('regenerate is not set in .github/backport.yml');
  return { config: cfg, errors };
}

/** True if a spec sync may change `file`: a generated path, or a spec artifact. */
export function allowed(cfg, file) {
  return isGenerated(cfg.generatedPaths, file) || cfg.artifacts.some((g) => matchGlob(g, file));
}

/** The files in `files` that need review: spec files the classifier cannot read. */
export function review(cfg, files) {
  const globs = cfg.reviewArtifacts ?? [];
  return files.filter((f) => globs.some((g) => matchGlob(g, f)));
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function tryGit(cwd, ...args) {
  try {
    return git(cwd, ...args).trim();
  } catch {
    return null;
  }
}

const changedFiles = (cwd, from, to) => git(cwd, 'diff', '-z', '--no-renames', '--name-only', from, to).split('\0').filter(Boolean);

/** Problems with the commits in start..sha; empty when they may be pushed. */
export function verify(cfg, { base, start, sha, cwd = process.cwd() }) {
  const errors = [];
  if (tryGit(cwd, 'merge-base', '--is-ancestor', start, sha) === null) {
    return [`${sha} does not build on ${start}`];
  }
  // Commits already on the base are trusted; only the sync's own commits are checked.
  const commits = lines(git(cwd, 'rev-list', '--parents', sha, `^${start}`, `^${base}`));
  for (const line of commits) {
    const [commit, ...parents] = line.split(' ');
    if (parents.length === 1) {
      for (const f of changedFiles(cwd, parents[0], commit)) {
        if (!allowed(cfg, f)) errors.push(`${commit} changes ${f}, which is neither generated nor a spec artifact`);
      }
    } else if (parents.length === 2) {
      // A merge of the base. Outside generated and spec paths it must hold exactly what
      // git's own merge of the two parents gives, so it can neither add content nor
      // restore an older version of a file the base has since changed.
      const [first, merged] = parents;
      if (tryGit(cwd, 'merge-base', '--is-ancestor', merged, base) === null) {
        errors.push(`${commit} merges ${merged}, which is not on ${base}`);
        continue;
      }
      const mt = spawnSync('git', ['merge-tree', '--write-tree', '-z', '--name-only', first, merged], { cwd, encoding: 'utf8' });
      if (mt.status !== 0 && mt.status !== 1) {
        errors.push(`could not recompute merge ${commit}: ${mt.stderr.trim()}`);
        continue;
      }
      const [tree, ...rest] = mt.stdout.split('\0');
      const conflicted = new Set(rest.slice(0, Math.max(0, rest.indexOf(''))));
      // Compared with the clean merge rather than with the first parent, so keeping the
      // first parent's version of a file the base changed (reverting the base) fails
      // too. The tree diff also covers file modes.
      for (const f of conflicted) {
        if (!allowed(cfg, f)) errors.push(`merge ${commit} resolves a conflict in ${f}, which is neither generated nor a spec artifact`);
      }
      for (const f of changedFiles(cwd, tree, commit)) {
        if (allowed(cfg, f) || conflicted.has(f)) continue;
        errors.push(`merge ${commit} changes ${f} to something other than the clean merge of ${first} and ${merged}`);
      }
    } else {
      errors.push(`${commit} has ${parents.length} parents`);
    }
  }
  return errors;
}

function opts(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--')) throw new Error(`unexpected argument: ${argv[i]}`);
    out[argv[i].slice(2)] = argv[i + 1];
  }
  return out;
}

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8').trim() || 'null');

export function main(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const [command, ...rest] = argv;
  const o = opts(rest);
  if (command === 'config') {
    const { config: cfg, errors } = config({ agent: readJson(o.agent), backport: readJson(o.backport) });
    for (const e of errors) stderr.write(`::error::${e}\n`);
    if (errors.length) return 2;
    stdout.write(`${JSON.stringify(cfg)}\n`);
    return 0;
  }
  if (command === 'outside') {
    const cfg = readJson(o.config);
    for (const f of readFileSync(o.changed, 'utf8').split('\0').filter(Boolean)) {
      if (!allowed(cfg, f)) stdout.write(`${f}\0`);
    }
    return 0;
  }
  if (command === 'review') {
    for (const k of ['config', 'from', 'to']) if (!o[k]) throw new Error(`--${k} is required`);
    for (const f of review(readJson(o.config), changedFiles(process.cwd(), o.from, o.to))) stdout.write(`${f}\n`);
    return 0;
  }
  if (command === 'verify') {
    for (const k of ['config', 'base', 'start', 'sha']) if (!o[k]) throw new Error(`--${k} is required`);
    const errors = verify(readJson(o.config), { base: o.base, start: o.start, sha: o.sha });
    for (const e of errors) stderr.write(`::error::${e}\n`);
    return errors.length ? 1 : 0;
  }
  throw new Error(`unknown command: ${command} (expected config, outside, review or verify)`);
}

// Compared as real paths: run through a symlinked checkout, argv[1] keeps the link.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`::error::${err.message}\n`);
    process.exitCode = 2;
  }
}
