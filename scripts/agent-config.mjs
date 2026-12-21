#!/usr/bin/env node
// Resolve the settings the agent workflows run with: an SDK's language, and the
// commands that define "verified" for it.
//
// Each SDK repo declares them once in .github/sdk-agent.yml (see
// schema/sdk-agent.schema.json), instead of copying them into every workflow
// that calls sdk-agent-example-coverage.yml, sdk-agent-pr-followup.yml or
// sdk-release-failure-analysis.yml. The workflows convert the file to JSON with
// `yq` (preinstalled on GitHub's Ubuntu runners), so this script needs no YAML
// parser.
//
//   node agent-config.mjs resolve --config cfg.json [--spec-refresh]
//     Inputs come from INPUT_LANGUAGE, INPUT_VERIFY_COMMANDS and
//     INPUT_VERIFY_ARTIFACTS. Writes LANGUAGE, VERIFY_COMMANDS and
//     VERIFY_ARTIFACTS to $GITHUB_ENV, `language` to $GITHUB_OUTPUT, and prints
//     the result as JSON.
//
// Exits 2 (with `::error::` lines) when the config is invalid or a setting is
// missing from both the inputs and the config.

import { randomBytes } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const LANGUAGES = ['js', 'python', 'csharp', 'go', 'rust', 'java', 'php', 'd'];
const KEYS = ['language', 'verify-commands', 'verify-artifacts', 'spec-refresh-commands', 'spec-refresh-artifacts', 'spec-review-artifacts'];

const blank = (s) => !String(s ?? '').trim();
const joinLines = (...parts) => parts.filter((p) => !blank(p)).map((p) => String(p).replace(/\n+$/, '')).join('\n');

/** Problems with a parsed .github/sdk-agent.yml; empty when it is valid. A null config is valid (no file). */
export function validate(config) {
  if (config === null || config === undefined) return [];
  if (typeof config !== 'object' || Array.isArray(config)) return ['the file must be a mapping'];
  const errors = [];
  for (const key of Object.keys(config)) {
    if (!KEYS.includes(key)) errors.push(`unknown key "${key}" (expected one of: ${KEYS.join(', ')})`);
  }
  for (const key of KEYS) {
    if (key in config && typeof config[key] !== 'string') {
      errors.push(`"${key}" must be a string (use a \`|\` block for several lines)`);
    }
  }
  if (typeof config.language === 'string' && !LANGUAGES.includes(config.language)) {
    errors.push(`"language" must be one of: ${LANGUAGES.join(', ')}`);
  }
  if ('verify-commands' in config && typeof config['verify-commands'] === 'string' && blank(config['verify-commands'])) {
    errors.push('"verify-commands" is empty');
  }
  // The artifacts licence the refresh to rewrite the spec; without a refresh they
  // would only let a verify command change it unnoticed.
  if (!blank(config['spec-refresh-artifacts']) && blank(config['spec-refresh-commands'])) {
    errors.push('"spec-refresh-artifacts" needs "spec-refresh-commands": nothing else may change those files');
  }
  if (!blank(config['spec-review-artifacts']) && blank(config['spec-refresh-artifacts'])) {
    errors.push('"spec-review-artifacts" needs "spec-refresh-artifacts": a spec sync may only change files listed there');
  }
  return errors;
}

/**
 * The settings a workflow runs with. A non-empty input wins over the config.
 * The verify commands and artifacts are taken as a unit, from the inputs when
 * `verify-commands` is passed and from the config otherwise, so a caller's own
 * list is never mixed with the file's. `specRefresh` (example coverage only)
 * runs the config's spec-refresh commands before its verify commands.
 */
export function resolve({ config, inputs = {}, specRefresh = false }) {
  const cfg = config ?? {};
  const errors = [];
  const language = blank(inputs.language) ? cfg.language : inputs.language.trim();
  if (blank(language)) errors.push('no language: pass the `language` input or set it in .github/sdk-agent.yml');
  else if (!LANGUAGES.includes(language)) errors.push(`unknown language "${language}" (expected one of: ${LANGUAGES.join(', ')})`);

  let verifyCommands;
  let verifyArtifacts;
  let source;
  if (!blank(inputs.verifyCommands)) {
    source = 'inputs';
    verifyCommands = inputs.verifyCommands;
    verifyArtifacts = inputs.verifyArtifacts ?? '';
  } else {
    source = '.github/sdk-agent.yml';
    const refresh = specRefresh && !blank(cfg['spec-refresh-commands']);
    verifyCommands = joinLines(refresh ? cfg['spec-refresh-commands'] : '', cfg['verify-commands']);
    verifyArtifacts = joinLines(cfg['verify-artifacts'], refresh ? cfg['spec-refresh-artifacts'] : '');
    if (blank(cfg['verify-commands'])) {
      errors.push('no verify commands: pass the `verify-commands` input or set them in .github/sdk-agent.yml');
    }
  }
  return { language: language ?? '', verifyCommands, verifyArtifacts, source, errors };
}

/** $GITHUB_ENV lines for multi-line values, with a delimiter no value contains. */
export function envFile(vars, delimiter = `EOF_${randomBytes(16).toString('hex')}`) {
  return Object.entries(vars)
    .map(([k, v]) => {
      if (String(v).includes(delimiter)) throw new Error(`${k} contains the delimiter`);
      return `${k}<<${delimiter}\n${v}\n${delimiter}\n`;
    })
    .join('');
}

function main(argv) {
  const [command, ...rest] = argv;
  const opt = (name) => {
    const i = rest.indexOf(name);
    return i < 0 ? undefined : rest[i + 1];
  };
  if (command !== 'resolve') {
    console.error('usage: agent-config.mjs resolve --config cfg.json [--spec-refresh]');
    return 2;
  }
  const path = opt('--config');
  const text = path ? readFileSync(path, 'utf8').trim() : '';
  const config = text ? JSON.parse(text) : null;
  const problems = validate(config);
  for (const p of problems) console.log(`::error::.github/sdk-agent.yml: ${p}`);
  if (problems.length) return 2;

  const env = process.env;
  const settings = resolve({
    config,
    inputs: { language: env.INPUT_LANGUAGE, verifyCommands: env.INPUT_VERIFY_COMMANDS, verifyArtifacts: env.INPUT_VERIFY_ARTIFACTS },
    specRefresh: rest.includes('--spec-refresh'),
  });
  for (const e of settings.errors) console.log(`::error::${e}`);
  if (settings.errors.length) return 2;

  if (env.GITHUB_ENV) {
    appendFileSync(env.GITHUB_ENV, envFile({ LANGUAGE: settings.language, VERIFY_COMMANDS: settings.verifyCommands, VERIFY_ARTIFACTS: settings.verifyArtifacts }));
  }
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `language=${settings.language}\n`);
  const { errors, ...shown } = settings;
  console.log(JSON.stringify(shown, null, 2));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
