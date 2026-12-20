// Find the Docker Hub images the SDK integration stacks pull, so that
// mirror-docker-images.yml can copy them to GHCR (camunda/sdk-infra#168).
//
// For every repo and every `main` / `stable/*` branch, it reads the compose
// files and `.env` in `docker/`, resolves `${VAR}` / `${VAR:-default}` the way
// Compose does (with no shell overrides, so `.env` wins over the default) and
// keeps the Docker Hub images under ALLOWED_PREFIXES. Nothing outside that
// allow-list is copied, because the copies are public under the camunda org.
//
// CLI: GH_TOKEN=... REPOS="camunda/a camunda/b" OUTPUT_FILE=images.json \
//   node discover-mirror-images.mjs
// PRIVATE_REPOS are read with PRIVATE_GH_TOKEN instead (the App token, for
// repos GITHUB_TOKEN cannot read); with no PRIVATE_GH_TOKEN they count as
// unreadable.
// writes a JSON array of `repo:tag` refs (to stdout without OUTPUT_FILE; the
// log and workflow commands go to stdout either way). A repo that cannot be read is a
// warning and sets a non-zero exit code after the list is printed, so the
// images that were found are still refreshed.

import { writeFileSync } from 'node:fs';

export const ALLOWED_PREFIXES = ['camunda/'];
const BRANCH = /^(main|stable\/.+)$/;
const COMPOSE_FILE = /^(docker-)?compose[\w.-]*\.ya?ml$/;

/** Parse a Compose `.env` file into a Map. */
export function parseEnv(text) {
  const env = new Map();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let value = m[2];
    const quoted = /^(['"])(.*?)\1(?:\s+#.*)?$/.exec(value);
    if (quoted) value = quoted[2];
    else value = value.replace(/\s+#.*$/, '');
    env.set(m[1], value);
  }
  return env;
}

/** The `image:` values in a compose file, unresolved. */
export function composeImages(text) {
  const images = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*image:\s*(.+?)\s*$/.exec(line);
    if (!m) continue;
    let value = m[1].replace(/\s+#.*$/, '');
    const quoted = /^(['"])(.*)\1$/.exec(value);
    if (quoted) value = quoted[2];
    images.push(value);
  }
  return images;
}

/**
 * Interpolate `${VAR}`, `${VAR:-default}` and `${VAR-default}` from `env`.
 * Returns null when a variable has neither a value nor a default.
 */
export function interpolate(value, env) {
  let unresolved = false;
  const out = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?)-([^}]*))?\}/g, (_, name, colon, fallback) => {
    const set = env.get(name);
    if (set !== undefined && (set !== '' || colon !== ':')) return set;
    if (fallback !== undefined) return fallback;
    unresolved = true;
    return '';
  });
  return unresolved ? null : out;
}

/**
 * Normalise an image reference to `namespace/name:tag` on Docker Hub, or null
 * for another registry, a digest reference or a malformed one. Must match
 * docker_hub_ref in actions/start-camunda/pull-image-cache.sh.
 */
export function dockerHubRef(image) {
  if (!image || /[@\s]/.test(image)) return null;
  let parts = image.split('/');
  const first = parts[0];
  if (parts.length > 1 && (/[.:]/.test(first) || first === 'localhost')) {
    if (first !== 'docker.io' && first !== 'index.docker.io') return null;
    parts = parts.slice(1);
  }
  if (parts.length === 1) parts = ['library', ...parts];
  let name = parts.join('/');
  let tag = 'latest';
  const colon = name.lastIndexOf(':');
  if (colon > name.lastIndexOf('/')) {
    tag = name.slice(colon + 1);
    name = name.slice(0, colon);
  }
  if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/.test(name)) return null;
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(tag)) return null;
  return `${name}:${tag}`;
}

/**
 * The allow-listed Docker Hub refs used by one branch's `docker/` directory.
 * `files` maps a file name in `docker/` to its contents.
 */
export function branchImages(files) {
  const env = files.has('.env') ? parseEnv(files.get('.env')) : new Map();
  const refs = new Set();
  for (const [name, text] of files) {
    if (!COMPOSE_FILE.test(name)) continue;
    for (const image of composeImages(text)) {
      const ref = dockerHubRef(interpolate(image, env));
      if (ref && ALLOWED_PREFIXES.some((p) => ref.startsWith(p))) refs.add(ref);
    }
  }
  return refs;
}

async function github(path, token, accept = 'application/vnd.github+json') {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: accept, 'X-GitHub-Api-Version': '2022-11-28' },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET ${path}: ${res.status} ${await res.text()}`);
  return accept.endsWith('raw') ? res.text() : res.json();
}

async function branches(repo, token) {
  const names = [];
  for (let page = 1; ; page++) {
    const batch = await github(`/repos/${repo}/branches?per_page=100&page=${page}`, token);
    if (!batch) throw new Error(`${repo} not found or not readable with this token`);
    names.push(...batch.map((b) => b.name).filter((n) => BRANCH.test(n)));
    if (batch.length < 100) return names;
  }
}

async function dockerFiles(repo, branch, token) {
  const ref = encodeURIComponent(branch);
  const listing = await github(`/repos/${repo}/contents/docker?ref=${ref}`, token);
  const files = new Map();
  if (!Array.isArray(listing)) return files;
  for (const entry of listing) {
    if (entry.type !== 'file' || (entry.name !== '.env' && !COMPOSE_FILE.test(entry.name))) continue;
    const text = await github(`/repos/${repo}/contents/docker/${encodeURIComponent(entry.name)}?ref=${ref}`, token, 'application/vnd.github.raw');
    if (text !== null) files.set(entry.name, text);
  }
  return files;
}

async function main() {
  const list = (v) => (v || '').split(/\s+/).filter(Boolean);
  const repos = [
    ...list(process.env.REPOS).map((repo) => ({ repo, token: process.env.GH_TOKEN })),
    ...list(process.env.PRIVATE_REPOS).map((repo) => ({ repo, token: process.env.PRIVATE_GH_TOKEN })),
  ];
  if (repos.length === 0) throw new Error('REPOS or PRIVATE_REPOS is required');
  const all = new Set();
  let failed = false;
  for (const { repo, token } of repos) {
    try {
      if (!token) throw new Error('no token to read it with');
      for (const branch of await branches(repo, token)) {
        const refs = branchImages(await dockerFiles(repo, branch, token));
        console.log(`${repo}@${branch}: ${[...refs].join(' ') || '(none)'}`);
        refs.forEach((r) => all.add(r));
      }
    } catch (err) {
      failed = true;
      console.log(`::warning::Cannot read ${repo}: ${err.message}`);
    }
  }
  const json = `${JSON.stringify([...all].sort())}\n`;
  if (process.env.OUTPUT_FILE) writeFileSync(process.env.OUTPUT_FILE, json);
  else process.stdout.write(json);
  if (failed) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.log(`::error::${err.message}`);
    process.exit(1);
  });
}
