// Tests for scripts/spec-sync.mjs and the refresh step of sdk-spec-sync.yml.
//
// verify() is what stands between the refresh job, which runs the repo's generator,
// and a push with the App token, so it is exercised against real git histories. The
// refresh step's bash is run as written in the workflow, against a local repo.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { allowed, config, review, verify } from '../scripts/spec-sync.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CFG = {
  language: 'js',
  refresh: 'true',
  regenerate: 'true',
  generatedPaths: ['src/gen', 'external-spec/bundled'],
  artifacts: ['external-spec/bundled/**'],
};

describe('spec-sync config', () => {
  it('combines sdk-agent.yml and backport.yml', () => {
    const { config: cfg, errors } = config({
      agent: { language: 'go', 'spec-refresh-commands': './scripts/bundle-spec.sh\n', 'spec-refresh-artifacts': 'external-spec/bundled/**\n' },
      backport: { 'generated-paths': ['client'], regenerate: './scripts/generate.sh' },
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(cfg, {
      language: 'go',
      refresh: './scripts/bundle-spec.sh\n',
      regenerate: './scripts/generate.sh',
      generatedPaths: ['client'],
      artifacts: ['external-spec/bundled/**'],
      reviewArtifacts: [],
    });
  });

  it('picks out the changed files the classifier cannot read', () => {
    const { config: cfg } = config({
      agent: { 'spec-refresh-commands': 'x', 'spec-refresh-artifacts': 'external-spec/**', 'spec-review-artifacts': 'external-spec/proto/**\n' },
      backport: { 'generated-paths': ['client'], regenerate: 'x' },
    });
    assert.deepEqual(review(cfg, ['external-spec/bundled/a.json', 'external-spec/proto/gateway.proto', 'client/x.go']),
      ['external-spec/proto/gateway.proto']);
    assert.deepEqual(review({ reviewArtifacts: [] }, ['external-spec/proto/gateway.proto']), []);
  });

  it('names every missing setting', () => {
    const { errors } = config({ agent: { language: 'js' }, backport: null });
    assert.equal(errors.length, 4);
    assert.match(errors.join('\n'), /spec-refresh-commands.*\n.*spec-refresh-artifacts.*\n.*generated-paths.*\n.*regenerate/);
  });
});

describe('spec-sync allowed paths', () => {
  it('allows files under generated paths and matching spec artifact globs', () => {
    const cfg = { ...CFG, generatedPaths: ['src/gen'], artifacts: ['external-spec/bundled/**'] };
    assert.ok(allowed(cfg, 'src/gen/models.ts'));
    assert.ok(allowed(cfg, 'external-spec/bundled/rest-api.bundle.json'));
    assert.ok(!allowed(cfg, 'src/gen-extra/x.ts'));
    assert.ok(!allowed(cfg, 'external-spec/README.md'));
    assert.ok(!allowed(cfg, 'examples/x.ts'));
  });
});

// A repo with `main` and a sync branch, built with plain git.
function repo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'spec-sync-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  };
  const commit = (msg, files) => {
    for (const [f, t] of Object.entries(files)) write(f, t);
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  commit('init', { 'src/gen/a.ts': '1', 'src/hand.ts': 'h1', 'external-spec/bundled/rest-api.bundle.json': '{}' });
  return { dir, git, write, commit, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe('spec-sync verify', () => {
  it('accepts commits that change only generated paths and spec artifacts', () => {
    const r = repo();
    const start = r.git('rev-parse', 'HEAD');
    r.git('checkout', '-q', '-b', 'sync');
    const sha = r.commit('gen', { 'src/gen/a.ts': '2', 'external-spec/bundled/rest-api.bundle.json': '{"a":1}' });
    assert.deepEqual(verify(CFG, { base: 'main', start, sha, cwd: r.dir }), []);
    r.cleanup();
  });

  it('rejects a commit that changes a hand-written file', () => {
    const r = repo();
    const start = r.git('rev-parse', 'HEAD');
    r.git('checkout', '-q', '-b', 'sync');
    const sha = r.commit('gen', { 'src/gen/a.ts': '2', 'src/hand.ts': 'evil' });
    assert.match(verify(CFG, { base: 'main', start, sha, cwd: r.dir }).join('\n'), /changes src\/hand\.ts/);
    r.cleanup();
  });

  it('rejects a head that does not build on the start', () => {
    const r = repo();
    const start = r.commit('a', { 'src/gen/a.ts': '2' });
    r.git('checkout', '-q', '-b', 'other', 'HEAD~1');
    const sha = r.commit('b', { 'src/gen/a.ts': '3' });
    assert.match(verify(CFG, { base: 'main', start, sha, cwd: r.dir }).join('\n'), /does not build on/);
    r.cleanup();
  });

  describe('merges of the base', () => {
    // main moves on (hand-written and generated); the sync branch has its own commit.
    function diverged() {
      const r = repo();
      r.git('checkout', '-q', '-b', 'sync');
      const start = r.commit('sync', { 'src/gen/a.ts': 'sync' });
      r.git('checkout', '-q', 'main');
      r.commit('main moves', { 'src/hand.ts': 'h2', 'src/gen/a.ts': 'main' });
      r.git('checkout', '-q', 'sync');
      return { r, start };
    }

    it("accepts a merge that takes the base's version of hand-written files", () => {
      const { r, start } = diverged();
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', '--no-edit', 'main'], { cwd: r.dir });
      r.git('checkout', '-q', '--theirs', '--', 'src/gen/a.ts');
      r.git('add', '-A');
      r.git('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.editor=true', 'commit', '-q', '--no-edit');
      const sha = r.git('rev-parse', 'HEAD');
      assert.deepEqual(verify(CFG, { base: 'main', start, sha, cwd: r.dir }), []);
      r.cleanup();
    });

    it('rejects a merge that puts new content into a hand-written file', () => {
      const { r, start } = diverged();
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', '--no-edit', '--no-commit', 'main'], { cwd: r.dir });
      r.git('checkout', '-q', '--theirs', '--', 'src/gen/a.ts');
      r.write('src/hand.ts', 'injected');
      r.git('add', '-A');
      r.git('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.editor=true', 'commit', '-q', '--no-edit');
      const sha = r.git('rev-parse', 'HEAD');
      assert.match(verify(CFG, { base: 'main', start, sha, cwd: r.dir }).join('\n'), /changes src\/hand\.ts to something other than the clean merge/);
      r.cleanup();
    });

    it("accepts a clean merge of the branch's and the base's edits to one hand-written file", () => {
      const r = repo();
      r.commit('two-line file', { 'src/hand.ts': 'top\nmiddle\nbottom\n' });
      r.git('checkout', '-q', '-b', 'sync');
      const start = r.commit('example edits the top', { 'src/hand.ts': 'TOP\nmiddle\nbottom\n' });
      r.git('checkout', '-q', 'main');
      r.commit('base edits the bottom', { 'src/hand.ts': 'top\nmiddle\nBOTTOM\n' });
      r.git('checkout', '-q', 'sync');
      r.git('-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', '--no-edit', 'main');
      const sha = r.git('rev-parse', 'HEAD');
      assert.equal(r.git('show', 'HEAD:src/hand.ts'), 'TOP\nmiddle\nBOTTOM');
      assert.deepEqual(verify(CFG, { base: 'main', start, sha, cwd: r.dir }), []);
      r.cleanup();
    });

    it('rejects a merge of an old base commit that restores an older hand-written file', () => {
      const r = repo();
      const old = r.git('rev-parse', 'HEAD');
      r.commit('base fixes the file', { 'src/hand.ts': 'fixed' });
      r.git('checkout', '-q', '-b', 'sync');
      const start = r.commit('sync', { 'src/gen/a.ts': 'sync' });
      // A merge with the old base commit as second parent whose tree has the old file.
      r.write('src/hand.ts', 'h1');
      r.git('add', '-A');
      const tree = r.git('write-tree');
      const sha = execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit-tree', tree, '-p', start, '-p', old, '-m', 'merge'],
        { cwd: r.dir, encoding: 'utf8' }).trim();
      assert.match(verify(CFG, { base: 'main', start, sha, cwd: r.dir }).join('\n'), /src\/hand\.ts/);
      r.cleanup();
    });

    it("rejects a merge that keeps the branch's old version of a file the base fixed", () => {
      const r = repo();
      r.git('checkout', '-q', '-b', 'sync');
      const start = r.commit('sync', { 'src/gen/a.ts': 'sync' });
      r.git('checkout', '-q', 'main');
      r.commit('base fixes the file', { 'src/hand.ts': 'h2' });
      r.git('checkout', '-q', 'sync');
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', '--no-commit', 'main'], { cwd: r.dir });
      r.git('checkout', '-q', start, '--', 'src/hand.ts');
      r.git('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.editor=true', 'commit', '-q', '--no-edit');
      const sha = r.git('rev-parse', 'HEAD');
      assert.equal(r.git('show', 'HEAD:src/hand.ts'), 'h1');
      assert.match(verify(CFG, { base: 'main', start, sha, cwd: r.dir }).join('\n'), /src\/hand\.ts/);
      r.cleanup();
    });

    it('rejects a merge of a commit that is not on the base', () => {
      const r = repo();
      r.git('checkout', '-q', '-b', 'sync');
      const start = r.commit('sync', { 'src/gen/a.ts': 'sync' });
      r.git('checkout', '-q', '-b', 'rogue', 'main');
      r.commit('rogue', { 'src/hand.ts': 'rogue' });
      r.git('checkout', '-q', 'sync');
      r.git('-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', '--no-edit', 'rogue');
      const sha = r.git('rev-parse', 'HEAD');
      assert.match(verify(CFG, { base: 'main', start, sha, cwd: r.dir }).join('\n'), /not on main/);
      r.cleanup();
    });
  });
});

// The merge and refresh steps' bash, as written in the workflow, run back to back (the
// toolchain steps between them do nothing here). The merge step only ever exits to fail.
const hasYq = spawnSync('yq', ['--version']).status === 0;
const step = (job, name) => execFileSync('yq', ['-r', `.jobs.${job}.steps[] | select(.name == "${name}") | .run`,
  path.join(ROOT, '.github/workflows/sdk-spec-sync.yml')], { encoding: 'utf8' });
const refreshScript = hasYq
  ? `${step('refresh', 'Merge the moved base')}\n${step('refresh', 'Refresh the spec and regenerate')}`
  : '';

describe('sdk-spec-sync.yml refresh step', { skip: !hasYq && 'yq is not installed' }, () => {
  let r;
  let tmp;
  before(() => {
    tmp = mkdtempSync(path.join(tmpdir(), 'spec-sync-run-'));
  });
  after(() => rmSync(tmp, { recursive: true, force: true }));

  // Runs the step on branch `spec-sync/main` built from `start`, with `upstream` as the
  // spec the refresh command fetches. regenerate copies the spec into src/gen.
  function run(r, { start, upstream, regenerate = 'cp external-spec/bundled/rest-api.bundle.json src/gen/spec.json' }) {
    const out = mkdtempSync(path.join(tmp, 'out-'));
    writeFileSync(path.join(out, 'status.json'), JSON.stringify({ base: 'main', branch: 'spec-sync/main', status: 'failed', reason: 'x' }));
    writeFileSync(path.join(tmp, 'upstream.json'), upstream);
    writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({
      ...CFG,
      refresh: `cp ${path.join(tmp, 'upstream.json')} external-spec/bundled/rest-api.bundle.json`,
      regenerate,
    }));
    try { symlinkSync(ROOT, path.join(r.dir, '.sdk-infra')); } catch { /* already linked */ }
    r.git('checkout', '-q', '-B', 'spec-sync/main', start);
    const res = spawnSync('bash', ['-c', refreshScript], {
      cwd: r.dir,
      encoding: 'utf8',
      env: {
        ...process.env, BASE: 'main', BRANCH: 'spec-sync/main', START: start, LEASE: '', OPEN_PR: '', BASE_SHA: start,
        OUT: out, RUNNER_TEMP: tmp,
        GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
      },
    });
    return { res, status: JSON.parse(readFileSync(path.join(out, 'status.json'), 'utf8')), out };
  }

  // The base is `main` itself here; the workflow uses origin/<base>, so alias it.
  function repoWithOrigin() {
    const r = repo();
    r.write('.git/info/exclude', '/.sdk-infra\n');
    r.git('update-ref', 'refs/remotes/origin/main', 'main');
    return r;
  }

  it('reports unchanged when upstream matches the committed spec', () => {
    const r = repoWithOrigin();
    const start = r.git('rev-parse', 'HEAD');
    const { res, status } = run(r, { start, upstream: '{}', regenerate: 'true' });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(status.status, 'unchanged');
    r.cleanup();
  });

  it('commits the refreshed spec and generated code, and bundles them', () => {
    const r = repoWithOrigin();
    const start = r.git('rev-parse', 'HEAD');
    const { res, status, out } = run(r, { start, upstream: '{"new":true}' });
    assert.equal(status.status, 'changed', res.stdout + res.stderr);
    assert.equal(r.git('log', '-1', '--format=%s'), 'chore(gen): sync upstream spec');
    assert.equal(r.git('show', 'HEAD:src/gen/spec.json'), '{"new":true}');
    assert.equal(status.start, start);
    assert.deepEqual(verify(CFG, { base: 'main', start, sha: status.sha, cwd: r.dir }), []);
    assert.equal(spawnSync('git', ['bundle', 'verify', '-q', path.join(out, 'sync.bundle')], { cwd: r.dir }).status, 0);
    r.cleanup();
  });

  it('fails when regeneration changes a file outside the generated paths', () => {
    const r = repoWithOrigin();
    const start = r.git('rev-parse', 'HEAD');
    const { status } = run(r, { start, upstream: '{"new":true}', regenerate: 'echo x > src/hand.ts' });
    assert.equal(status.status, 'failed');
    assert.match(status.reason, /outside `generated-paths`.*src\/hand\.ts/);
    r.cleanup();
  });

  it('fails when an earlier line of a multi-line command fails', () => {
    const r = repoWithOrigin();
    const start = r.git('rev-parse', 'HEAD');
    const { status } = run(r, { start, upstream: '{"new":true}', regenerate: 'false\ntrue' });
    assert.equal(status.status, 'failed');
    assert.match(status.reason, /regenerate command failed/);
    r.cleanup();
  });

  it('merges a moved base, taking its side of conflicts in generated code', () => {
    const r = repoWithOrigin();
    r.git('checkout', '-q', '-b', 'spec-sync/main');
    const start = r.commit('previous sync', { 'src/gen/a.ts': 'sync' });
    r.git('checkout', '-q', 'main');
    r.commit('main moves', { 'src/gen/a.ts': 'main', 'src/hand.ts': 'h2' });
    r.git('update-ref', 'refs/remotes/origin/main', 'main');
    const { res, status } = run(r, { start, upstream: '{"new":true}' });
    assert.equal(status.status, 'changed', res.stdout + res.stderr);
    assert.equal(r.git('show', 'HEAD:src/hand.ts'), 'h2');
    assert.deepEqual(verify(CFG, { base: 'origin/main', start, sha: status.sha, cwd: r.dir }), []);
    r.cleanup();
  });

  // A branch whose last sync matches upstream, and a base that has moved on since.
  function movedBase({ mainFiles }) {
    const r = repoWithOrigin();
    r.git('checkout', '-q', '-b', 'spec-sync/main');
    const start = r.commit('previous sync', {
      'external-spec/bundled/rest-api.bundle.json': '{"v":2}',
      'src/gen/spec.json': '{"v":2}',
    });
    r.git('checkout', '-q', 'main');
    r.commit('main moves', mainFiles);
    r.git('update-ref', 'refs/remotes/origin/main', 'main');
    return { r, start };
  }

  // The SDK repos do not require up-to-date branches, so this push is what re-runs PR CI
  // against the current base before auto-merge.
  it('pushes a clean merge of the moved base even when nothing else changed', () => {
    const { r, start } = movedBase({ mainFiles: { 'src/hand.ts': 'h2' } });
    const { res, status } = run(r, { start, upstream: '{"v":2}' });
    assert.equal(status.status, 'changed', res.stdout + res.stderr);
    assert.equal(r.git('rev-parse', `${status.sha}^1`), start);
    assert.equal(r.git('rev-parse', `${status.sha}^2`), r.git('rev-parse', 'origin/main'));
    r.cleanup();
  });

  it('stops on a merge conflict in a hand-written file', () => {
    const r = repoWithOrigin();
    r.git('checkout', '-q', '-b', 'spec-sync/main');
    const start = r.commit('a person edits the sync branch', { 'src/hand.ts': 'mine' });
    r.git('checkout', '-q', 'main');
    r.commit('main moves', { 'src/hand.ts': 'theirs' });
    r.git('update-ref', 'refs/remotes/origin/main', 'main');
    const { status } = run(r, { start, upstream: '{"new":true}' });
    assert.equal(status.status, 'conflict');
    assert.match(status.reason, /src\/hand\.ts/);
    r.cleanup();
  });
});

// The publish step's bash, as written in the workflow, with `gh` stubbed and the
// authenticated GitHub remote redirected to a local bare repository.
const publishScript = hasYq ? step('publish', 'Push and open or update pull requests') : '';

describe('sdk-spec-sync.yml publish step', { skip: !hasYq && 'yq is not installed' }, () => {
  const SPEC = (paths) => JSON.stringify({ openapi: '3.0.3', info: { title: 'A', version: '1' }, paths, components: { schemas: {} } });
  const OP = { get: { operationId: 'listWidgets', responses: { 200: { description: 'OK' } } } };
  let tmp;
  before(() => {
    tmp = mkdtempSync(path.join(tmpdir(), 'spec-sync-pub-'));
    mkdirSync(path.join(tmp, 'bin'));
    // Logs every call; `pr list` answers with $GH_STUB_PR, `pr create` with a PR URL.
    writeFileSync(path.join(tmp, 'bin', 'gh'), `#!/usr/bin/env bash
# One line per call, ending with the sync branch's head on the remote at that moment.
printf '%s @%s\\n' "$(printf '%s' "$*" | tr '\\n' ' ')" "$(git --git-dir "$GH_STUB_REMOTE" rev-parse -q --verify refs/heads/spec-sync/main 2>/dev/null)" >> "$GH_STUB_LOG"
case "$1 $2" in
  "pr list") printf '%s\\n' "\${GH_STUB_PR:-}" ;;
  "pr create") echo "https://github.com/o/r/pull/7" ;;
  "pr view")
    # Applies --jq like gh does; a filter the stubbed JSON cannot satisfy prints nothing.
    filter=""; prev=""; for a in "$@"; do [ "$prev" = "--jq" ] && filter="$a"; prev="$a"; done
    if [ -n "$filter" ]; then printf '%s' "\${GH_STUB_VIEW:-{\}}" | jq -r "$filter" 2>/dev/null || true
    else printf '%s\\n' "\${GH_STUB_VIEW:-}"; fi ;;
esac
`, { mode: 0o755 });
  });
  after(() => rmSync(tmp, { recursive: true, force: true }));

  // A bare "GitHub" remote with main, plus a work clone and a publish clone.
  // With `reviewProto`, the repo refreshes a gateway.proto the classifier cannot read.
  function setup({ reviewProto = false } = {}) {
    const dir = mkdtempSync(path.join(tmp, 'case-'));
    const run = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    run(dir, 'init', '-q', '--bare', '-b', 'main', 'remote.git');
    const remote = path.join(dir, 'remote.git');
    run(dir, 'clone', '-q', remote, 'work');
    const work = path.join(dir, 'work');
    const files = {
      '.github/sdk-agent.yml': reviewProto
        ? 'language: go\nverify-commands: "true"\nspec-refresh-commands: "true"\nspec-refresh-artifacts: |\n  external-spec/bundled/**\n  external-spec/proto/**\nspec-review-artifacts: |\n  external-spec/proto/**\n'
        : 'language: js\nverify-commands: "true"\nspec-refresh-commands: "true"\nspec-refresh-artifacts: |\n  external-spec/bundled/**\n',
      'external-spec/proto/gateway.proto': 'v1',
      '.github/backport.yml': 'generated-paths:\n  - src/gen\n  - external-spec/bundled\nregenerate: "true"\n',
      'external-spec/bundled/rest-api.bundle.json': SPEC({}),
      'src/gen/a.ts': '1',
      'src/hand.ts': 'h1',
    };
    for (const [f, t] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(work, f)), { recursive: true });
      writeFileSync(path.join(work, f), t);
    }
    run(work, 'add', '-A');
    run(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
    run(work, 'push', '-q', 'origin', 'HEAD:main');
    run(dir, 'clone', '-q', remote, 'pub');
    const pub = path.join(dir, 'pub');
    symlinkSync(ROOT, path.join(pub, '.sdk-infra'));
    writeFileSync(path.join(pub, '.git/info/exclude'), '/.sdk-infra\n');
    return { dir, remote, work, pub, git: (cwd, ...a) => run(cwd, ...a) };
  }

  // Commits `files` on a branch from `from` in the work clone and writes the refresh
  // job's result for it, as the publish job downloads it.
  function result(c, { from, files, lease = '', start = from }) {
    c.git(c.work, 'checkout', '-q', '-B', 'tmp', from);
    for (const [f, t] of Object.entries(files)) writeFileSync(path.join(c.work, f), t);
    c.git(c.work, 'add', '-A');
    c.git(c.work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'chore(gen): sync upstream spec');
    const sha = c.git(c.work, 'rev-parse', 'HEAD');
    const out = path.join(c.dir, 'results', 'spec-sync-0');
    mkdirSync(out, { recursive: true });
    c.git(c.work, 'bundle', 'create', '-q', path.join(out, 'sync.bundle'), 'HEAD', `^${start}`);
    writeFileSync(path.join(out, 'status.json'), JSON.stringify({ base: 'main', branch: 'spec-sync/main', status: 'changed', reason: '', sha, lease, start }));
    return sha;
  }

  function publish(c, { pr = '', view = '', prefix = 'spec-sync/', breaking = '' } = {}) {
    const log = path.join(c.dir, 'gh.log');
    writeFileSync(log, '');
    const res = spawnSync('bash', ['-c', publishScript], {
      cwd: c.pub,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${path.join(tmp, 'bin')}:${process.env.PATH}`,
        GH_STUB_LOG: log, GH_STUB_PR: pr, GH_STUB_VIEW: view, GH_STUB_REMOTE: c.remote, GH_TOKEN: 'tok', APP_TOKEN: 'tok',
        GITHUB_REPOSITORY: 'o/r', GITHUB_REPOSITORY_OWNER: 'o', GITHUB_STEP_SUMMARY: path.join(c.dir, 'summary.md'),
        RUNNER_TEMP: c.dir, BASES: '["main"]', PREFIX: prefix, SPEC_PATH: 'external-spec/bundled/rest-api.bundle.json',
        HOLD_LABEL: 'agent-hold', BREAKING_BRANCHES: breaking, RUN_URL: 'https://example.invalid/run',
        GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${c.remote}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://x-access-token:tok@github.com/o/r.git',
      },
    });
    // --git-dir: some git configs refuse to run inside a bare repository (safe.bareRepository).
    const remoteHead = spawnSync('git', ['--git-dir', c.remote, 'rev-parse', '-q', '--verify', 'refs/heads/spec-sync/main'], { encoding: 'utf8' }).stdout.trim();
    return { res, gh: readFileSync(log, 'utf8'), remoteHead, output: res.stdout + res.stderr };
  }

  it('pushes a new sync branch and opens a PR titled from the spec diff', () => {
    const c = setup();
    const main = c.git(c.work, 'rev-parse', 'origin/main');
    const sha = result(c, { from: main, files: { 'external-spec/bundled/rest-api.bundle.json': SPEC({ '/widgets': OP }) } });
    const { res, gh, remoteHead, output } = publish(c);
    assert.equal(res.status, 0, output);
    assert.equal(remoteHead, sha, output);
    assert.match(gh, /^pr create .*--title feat\(gen\): sync upstream spec \(\+1 operation\)/m);
  });

  it('does not push commits that change hand-written files', () => {
    const c = setup();
    const main = c.git(c.work, 'rev-parse', 'origin/main');
    result(c, { from: main, files: { 'external-spec/bundled/rest-api.bundle.json': SPEC({ '/widgets': OP }), 'src/hand.ts': 'evil' } });
    const { res, gh, remoteHead, output } = publish(c);
    assert.equal(res.status, 1, output);
    assert.equal(remoteHead, '');
    assert.doesNotMatch(gh, /pr create/);
  });

  it('refuses to restart a branch from the base while its PR is open', () => {
    const c = setup();
    const main = c.git(c.work, 'rev-parse', 'origin/main');
    // The open PR's branch carries an example a person added.
    const prHead = result(c, { from: main, files: { 'src/gen/a.ts': '2' } });
    c.git(c.work, 'push', '-q', 'origin', `${prHead}:refs/heads/spec-sync/main`);
    // A result claiming a fresh start from main, leased on the current branch head.
    result(c, { from: main, files: { 'external-spec/bundled/rest-api.bundle.json': SPEC({ '/widgets': OP }) }, lease: prHead });
    const { res, remoteHead, output } = publish(c, { pr: '7' });
    assert.equal(res.status, 1, output);
    assert.match(output, /#7 is open, but the refresh did not build on spec-sync\/main/);
    assert.equal(remoteHead, prHead);
  });

  it('skips, without failing, when the branch moved during the run', () => {
    const c = setup();
    const main = c.git(c.work, 'rev-parse', 'origin/main');
    const first = result(c, { from: main, files: { 'src/gen/a.ts': '2' } });
    c.git(c.work, 'push', '-q', 'origin', `${first}:refs/heads/spec-sync/main`);
    result(c, { from: first, files: { 'src/gen/a.ts': '3' }, lease: first });
    const moved = result(c, { from: first, files: { 'src/gen/a.ts': '4' } });
    c.git(c.work, 'push', '-q', 'origin', `${moved}:refs/heads/spec-sync/main`);
    // Re-write the result for the run that saw `first` (result() overwrote it).
    const sha = result(c, { from: first, files: { 'src/gen/a.ts': '3' }, lease: first });
    const { res, remoteHead, output } = publish(c, { pr: '7' });
    assert.equal(res.status, 0, output);
    assert.match(output, /moved while it was being refreshed/);
    assert.equal(remoteHead, moved);
    assert.notEqual(remoteHead, sha);
  });

  // An unchanged branch with an open PR: the publish job repairs the PR's title and
  // hold label from what the branch holds.
  function unchangedWithOpenPr(c, spec) {
    const main = c.git(c.work, 'rev-parse', 'origin/main');
    const head = result(c, { from: main, files: { 'external-spec/bundled/rest-api.bundle.json': spec } });
    c.git(c.work, 'push', '-q', 'origin', `${head}:refs/heads/spec-sync/main`);
    writeFileSync(path.join(c.dir, 'results', 'spec-sync-0', 'status.json'),
      JSON.stringify({ base: 'main', branch: 'spec-sync/main', status: 'unchanged', reason: '', open: '7' }));
    return head;
  }

  it('retitles an open PR on an unchanged branch whose title is stale', () => {
    const c = setup();
    unchangedWithOpenPr(c, SPEC({ '/widgets': OP }));
    const { res, gh, output } = publish(c, { pr: '7', view: JSON.stringify({ title: 'chore(gen): sync upstream spec', body: 'x' }) });
    assert.equal(res.status, 0, output);
    assert.match(gh, /^pr edit 7 .*--title feat\(gen\): sync upstream spec \(\+1 operation\)/m);
  });

  it('withdraws a queued request around retitling an open PR, so it cannot merge under the old type', () => {
    const c = setup();
    unchangedWithOpenPr(c, SPEC({ '/widgets': OP }));
    const view = JSON.stringify({ title: 'chore(gen): sync upstream spec', body: 'x', autoMergeRequest: { enabledAt: 'now' } });
    const { res, gh, output } = publish(c, { pr: '7', view });
    assert.equal(res.status, 0, output);
    const lines = gh.split('\n');
    const edit = lines.findIndex((l) => /^pr edit 7 .*--title feat\(gen\)/.test(l));
    assert.ok(edit > 0, gh);
    assert.match(lines.slice(0, edit).join('\n'), /^pr merge 7 .*--disable-auto/m);
    assert.match(lines.slice(edit + 1).join('\n'), /^pr merge 7 .*--disable-auto/m);
  });

  it('leaves a queued request alone when the title is already current', () => {
    const c = setup();
    unchangedWithOpenPr(c, SPEC({ '/widgets': OP }));
    const first = publish(c, { pr: '7', view: JSON.stringify({ title: 'chore(gen): sync upstream spec', body: 'x' }) });
    const title = /--title (feat\(gen\): sync upstream spec \(\+1 operation\))/.exec(first.gh)[1];
    const { gh } = publish(c, { pr: '7', view: JSON.stringify({ title, body: 'x', autoMergeRequest: { mergeMethod: 'SQUASH', commitHeadline: title } }) });
    assert.doesNotMatch(gh, /--disable-auto/);
  });

  it('adds the hold label to a breaking open PR, and leaves a correct one alone', () => {
    const c = setup();
    // The base has /widgets; the branch removes it.
    const main = c.git(c.work, 'rev-parse', 'origin/main');
    c.git(c.work, 'checkout', '-q', '-B', 'base2', main);
    writeFileSync(path.join(c.work, 'external-spec/bundled/rest-api.bundle.json'), SPEC({ '/widgets': OP }));
    c.git(c.work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'base has widgets');
    c.git(c.work, 'push', '-q', 'origin', 'HEAD:main');
    c.git(c.pub, 'fetch', '-q', 'origin');
    unchangedWithOpenPr(c, SPEC({}));
    const { res, gh, output } = publish(c, { pr: '7', view: JSON.stringify({ title: 'feat(gen)!: sync upstream spec', body: 'Breaking:\n- GET /widgets: operation removed\n\nSynced' }) });
    assert.equal(res.status, 0, output);
    assert.doesNotMatch(gh, /--title/);
    assert.match(gh, /--add-label agent-hold/);
  });

  it('approves rather than holds a breaking open PR on a base in breaking-branches', () => {
    const c = setup();
    const main = c.git(c.work, 'rev-parse', 'origin/main');
    c.git(c.work, 'checkout', '-q', '-B', 'base2', main);
    writeFileSync(path.join(c.work, 'external-spec/bundled/rest-api.bundle.json'), SPEC({ '/widgets': OP }));
    c.git(c.work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'base has widgets');
    c.git(c.work, 'push', '-q', 'origin', 'HEAD:main');
    c.git(c.pub, 'fetch', '-q', 'origin');
    unchangedWithOpenPr(c, SPEC({}));
    const view = JSON.stringify({ title: 'feat(gen)!: sync upstream spec', body: 'Breaking:\n- GET /widgets: operation removed\n\nSynced' });
    const allowed = publish(c, { pr: '7', view, breaking: 'stable/*\n  main  \n' });
    assert.equal(allowed.res.status, 0, allowed.output);
    assert.match(allowed.gh, /--add-label breaking-change-approved/);
    assert.doesNotMatch(allowed.gh, /agent-hold/);
    // A base the globs do not match is still held.
    const held = publish(c, { pr: '7', view, breaking: 'stable/*\n' });
    assert.match(held.gh, /--add-label agent-hold/);
    assert.doesNotMatch(held.gh, /breaking-change-approved/);
  });

  it('withdraws a request queued under a stale headline before approving a PR whose title is already right', () => {
    const c = setup();
    const main = c.git(c.work, 'rev-parse', 'origin/main');
    c.git(c.work, 'checkout', '-q', '-B', 'base2', main);
    writeFileSync(path.join(c.work, 'external-spec/bundled/rest-api.bundle.json'), SPEC({ '/widgets': OP }));
    c.git(c.work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'base has widgets');
    c.git(c.work, 'push', '-q', 'origin', 'HEAD:main');
    c.git(c.pub, 'fetch', '-q', 'origin');
    unchangedWithOpenPr(c, SPEC({}));
    // The title the classifier gives this branch, as a person might already have set it.
    const probe = publish(c, { pr: '7', view: JSON.stringify({ title: 'x', body: 'x' }), breaking: 'main' });
    const title = /--title (feat\(gen\)!: .*?) --body/.exec(probe.gh)[1];
    const run = (autoMergeRequest) => publish(c, {
      pr: '7', breaking: 'main', view: JSON.stringify({ title, body: 'Breaking:\n- GET /widgets: operation removed\n\nSynced', autoMergeRequest }),
    });
    const stale = run({ mergeMethod: 'SQUASH', commitHeadline: 'chore(gen): sync upstream spec' });
    assert.equal(stale.res.status, 0, stale.output);
    assert.doesNotMatch(stale.gh, /--title/);
    const lines = stale.gh.split('\n');
    const withdraw = lines.findIndex((l) => /^pr merge 7 .*--disable-auto/.test(l));
    const approve = lines.findIndex((l) => /--add-label breaking-change-approved/.test(l));
    assert.ok(withdraw >= 0 && withdraw < approve, stale.gh);
    // A request that would land the current title stays queued; another method does not.
    assert.doesNotMatch(run({ mergeMethod: 'SQUASH', commitHeadline: title }).gh, /--disable-auto/);
    assert.doesNotMatch(run({ mergeMethod: 'SQUASH', commitHeadline: `${title} (#7)` }).gh, /--disable-auto/);
    assert.match(run({ mergeMethod: 'MERGE', commitHeadline: title }).gh, /--disable-auto/);
  });

  it('notes the approval in the description of a breaking PR it opens on a breaking-branches base', () => {
    const c = setup();
    const main = c.git(c.work, 'rev-parse', 'origin/main');
    c.git(c.work, 'checkout', '-q', '-B', 'base2', main);
    writeFileSync(path.join(c.work, 'external-spec/bundled/rest-api.bundle.json'), SPEC({ '/widgets': OP }));
    c.git(c.work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'base has widgets');
    c.git(c.work, 'push', '-q', 'origin', 'HEAD:main');
    const base = c.git(c.work, 'rev-parse', 'HEAD');
    result(c, { from: base, files: { 'external-spec/bundled/rest-api.bundle.json': SPEC({}) } });
    const { res, gh, output } = publish(c, { breaking: 'main' });
    assert.equal(res.status, 0, output);
    assert.match(gh, /^pr create .*--title feat\(gen\)!: sync upstream spec.*accepted on `main`/m);
    assert.match(gh, /^pr edit 7 --repo o\/r --add-label breaking-change-approved/m);
  });

  it('classifies against the merge base, so operations the base gained meanwhile do not read as removed', () => {
    const c = setup();
    const main = c.git(c.work, 'rev-parse', 'origin/main');
    result(c, { from: main, files: { 'src/gen/a.ts': '2' } });
    // The base gains an operation after the refresh started.
    c.git(c.work, 'checkout', '-q', '-B', 'moved', main);
    writeFileSync(path.join(c.work, 'external-spec/bundled/rest-api.bundle.json'), SPEC({ '/widgets': OP }));
    c.git(c.work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'base gains an operation');
    c.git(c.work, 'push', '-q', 'origin', 'HEAD:main');
    const { res, gh, output } = publish(c);
    assert.equal(res.status, 0, output);
    assert.doesNotMatch(gh, /agent-hold|BREAKING/);
    assert.match(gh, /^pr create .*--title chore\(gen\): sync upstream spec/m);
  });

  it('retitles, labels and dequeues an auto-merging PR before pushing a breaking update to it', () => {
    const c = setup();
    const main = c.git(c.work, 'rev-parse', 'origin/main');
    c.git(c.work, 'checkout', '-q', '-B', 'base2', main);
    writeFileSync(path.join(c.work, 'external-spec/bundled/rest-api.bundle.json'), SPEC({ '/widgets': OP }));
    c.git(c.work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'base has widgets');
    c.git(c.work, 'push', '-q', 'origin', 'HEAD:main');
    const base = c.git(c.work, 'rev-parse', 'HEAD');
    const prHead = result(c, { from: base, files: { 'src/gen/a.ts': '2' } });
    c.git(c.work, 'push', '-q', 'origin', `${prHead}:refs/heads/spec-sync/main`);
    const sha = result(c, { from: prHead, files: { 'external-spec/bundled/rest-api.bundle.json': SPEC({}) }, lease: prHead });
    const view = JSON.stringify({ title: 'chore(gen): sync upstream spec', body: 'x', autoMergeRequest: { enabledAt: 'now' } });
    const { res, gh, remoteHead, output } = publish(c, { pr: '7', view });
    assert.equal(res.status, 0, output);
    assert.equal(remoteHead, sha);
    const at = (re) => { const l = gh.split('\n').find((x) => re.test(x)); assert.ok(l, `${re} in\n${gh}`); return l.split(' @')[1]; };
    // All three happen while the branch still holds the old head.
    assert.equal(at(/^pr edit 7 .*--title feat\(gen\)/), prHead);
    assert.equal(at(/^pr edit 7 --repo o\/r --add-label agent-hold/), prHead);
    assert.equal(at(/^pr merge 7 .*--disable-auto/), prHead);
    // And again once the new head is pushed, for a request queued in between.
    const after = gh.split('\n').filter((l) => /^pr merge 7 .*--disable-auto/.test(l)).map((l) => l.split(' @')[1]);
    assert.ok(after.includes(sha), gh);
  });

  it('holds a new PR that changes a review-only spec file, titled at least fix(gen)', () => {
    const c = setup({ reviewProto: true });
    const main = c.git(c.work, 'rev-parse', 'origin/main');
    result(c, { from: main, files: { 'external-spec/proto/gateway.proto': 'v2' } });
    const { res, gh, output } = publish(c);
    assert.equal(res.status, 0, output);
    assert.match(gh, /^pr create .*--title fix\(gen\): sync upstream spec .*Held for review.*- `external-spec\/proto\/gateway\.proto`/m);
    assert.match(gh, /^pr edit 7 --repo o\/r --add-label agent-hold/m);
  });

  it('keeps a title a reviewer raised on a review-held PR, and still holds it', () => {
    const c = setup({ reviewProto: true });
    // An unchanged branch with an open PR, whose sync changed only the proto.
    const main = c.git(c.work, 'rev-parse', 'origin/main');
    const head = result(c, { from: main, files: { 'external-spec/proto/gateway.proto': 'v2' } });
    c.git(c.work, 'push', '-q', 'origin', `${head}:refs/heads/spec-sync/main`);
    writeFileSync(path.join(c.dir, 'results', 'spec-sync-0', 'status.json'),
      JSON.stringify({ base: 'main', branch: 'spec-sync/main', status: 'unchanged', reason: '', open: '7' }));
    const raised = 'feat(gen): sync upstream spec and add the StreamJobs RPC';
    const kept = publish(c, { pr: '7', view: JSON.stringify({ title: raised, body: 'x' }) });
    assert.equal(kept.res.status, 0, kept.output);
    assert.doesNotMatch(kept.gh, /--title/);
    assert.match(kept.gh, /--add-label agent-hold/);
    // A lower title (the computed fix) does not overrule the floor either way.
    const lowered = publish(c, { pr: '7', view: JSON.stringify({ title: 'chore(gen): sync upstream spec', body: 'x' }) });
    assert.match(lowered.gh, /^pr edit 7 .*--title fix\(gen\): sync upstream spec/m);
  });

  it('holds a review-only change even on a breaking-branches base', () => {
    const c = setup({ reviewProto: true });
    const main = c.git(c.work, 'rev-parse', 'origin/main');
    c.git(c.work, 'checkout', '-q', '-B', 'base2', main);
    writeFileSync(path.join(c.work, 'external-spec/bundled/rest-api.bundle.json'), SPEC({ '/widgets': OP }));
    c.git(c.work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'base has widgets');
    c.git(c.work, 'push', '-q', 'origin', 'HEAD:main');
    const base = c.git(c.work, 'rev-parse', 'HEAD');
    result(c, { from: base, files: { 'external-spec/bundled/rest-api.bundle.json': SPEC({}), 'external-spec/proto/gateway.proto': 'v2' } });
    const { res, gh, output } = publish(c, { breaking: 'main' });
    assert.equal(res.status, 0, output);
    assert.match(gh, /^pr create .*--title feat\(gen\)!: sync upstream spec/m);
    assert.match(gh, /--add-label breaking-change-approved/);
    assert.match(gh, /--add-label agent-hold/);
    // The approval note must not claim the PR escapes the hold.
    assert.match(gh, /^pr create .*breaking OpenAPI change\. It is still held for the review below\./m);
    assert.doesNotMatch(gh, /instead of being held/);
  });

  // An open PR on an unchanged branch whose sync changed `files`, with title `title`.
  function openReviewPr(c, files) {
    const main = c.git(c.work, 'rev-parse', 'origin/main');
    const head = result(c, { from: main, files });
    c.git(c.work, 'push', '-q', 'origin', `${head}:refs/heads/spec-sync/main`);
    writeFileSync(path.join(c.dir, 'results', 'spec-sync-0', 'status.json'),
      JSON.stringify({ base: 'main', branch: 'spec-sync/main', status: 'unchanged', reason: '', open: '7' }));
  }
  const bodyEdit = (gh) => gh.split('\n').find((l) => /^pr edit 7 --repo o\/r --body /.test(l));

  it('keeps the review section of an open PR current without retitling it or touching other text', () => {
    const c = setup({ reviewProto: true });
    openReviewPr(c, { 'external-spec/proto/gateway.proto': 'v2' });
    const title = 'fix(gen): sync upstream spec';
    // Added to a PR whose title is already right.
    const added = publish(c, { pr: '7', view: JSON.stringify({ title, body: 'Reviewer notes.' }) });
    assert.equal(added.res.status, 0, added.output);
    assert.doesNotMatch(added.gh, /--title/);
    assert.match(bodyEdit(added.gh), /--body Reviewer notes\.\s+<!-- spec-sync:review -->.*gateway\.proto.*<!-- \/spec-sync:review -->/);
    // A stale file list is replaced, and the text around it kept.
    const stale = 'Reviewer notes.\n\n<!-- spec-sync:review -->\n- `old.proto`\n<!-- /spec-sync:review -->\n\nMore notes.';
    const updated = publish(c, { pr: '7', view: JSON.stringify({ title, body: stale }) });
    const edit = bodyEdit(updated.gh);
    assert.match(edit, /^pr edit 7 --repo o\/r --body Reviewer notes\..*gateway\.proto.*<!-- \/spec-sync:review -->\s+More notes\./);
    assert.doesNotMatch(edit, /old\.proto/);
    // Already current: no edit.
    const section = '<!-- spec-sync:review -->\n'
      + '**Held for review.** This sync changes spec files the classifier cannot read (`spec-review-artifacts`):\n\n'
      + '- `external-spec/proto/gateway.proto`\n\n'
      + 'Check them, retitle the PR `feat(gen)` or `feat(gen)!` if they add or break API, and merge it. Spec sync keeps a raised title.\n'
      + '<!-- /spec-sync:review -->';
    const again = publish(c, { pr: '7', view: JSON.stringify({ title, body: `Reviewer notes.\n\n${section}` }) });
    assert.equal(bodyEdit(again.gh), undefined, again.gh);
  });

  it('removes the review section once the review-only files no longer change', () => {
    const c = setup({ reviewProto: true });
    openReviewPr(c, { 'src/gen/a.ts': '2' });
    const body = 'Notes.\n\n<!-- spec-sync:review -->\n- `external-spec/proto/gateway.proto`\n<!-- /spec-sync:review -->';
    const { res, gh, output } = publish(c, { pr: '7', view: JSON.stringify({ title: 'chore(gen): sync upstream spec', body }) });
    assert.equal(res.status, 0, output);
    assert.match(bodyEdit(gh), /^pr edit 7 --repo o\/r --body Notes\. @/);
    assert.doesNotMatch(gh, /agent-hold/);
  });

  it('does not hold a sync that leaves the review-only files alone', () => {
    const c = setup({ reviewProto: true });
    const main = c.git(c.work, 'rev-parse', 'origin/main');
    result(c, { from: main, files: { 'src/gen/a.ts': '2' } });
    const { res, gh, output } = publish(c);
    assert.equal(res.status, 0, output);
    assert.match(gh, /^pr create .*--title chore\(gen\): sync upstream spec/m);
    assert.doesNotMatch(gh, /agent-hold|Held for review/);
  });

  it('refuses to publish when an empty branch prefix makes the sync branch the base', () => {
    const c = setup();
    const main = c.git(c.work, 'rev-parse', 'origin/main');
    result(c, { from: main, files: { 'src/gen/a.ts': '2' }, lease: main });
    const { res, output } = publish(c, { prefix: '' });
    assert.equal(res.status, 1, output);
    assert.match(output, /would be the base branch itself/);
    assert.equal(c.git(c.work, 'ls-remote', 'origin', 'refs/heads/main').split('\t')[0], main);
  });

  it('plan rejects a sync branch that is itself a configured base', () => {
    const plan = step('plan', 'Choose the branches to sync');
    const run = (branches, daily = '') => spawnSync('bash', ['-c', plan], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${path.join(tmp, 'bin')}:${process.env.PATH}`, GH_STUB_LOG: path.join(tmp, 'plan.log'),
        GH_STUB_REMOTE: '/nonexistent', EVENT: 'workflow_dispatch', BRANCHES: branches, DAILY: daily, DAILY_HOUR: '3', ONLY: '',
        PREFIX: 'spec-sync/', GITHUB_OUTPUT: path.join(tmp, 'plan.out'), GITHUB_REPOSITORY: 'o/r' },
    });
    const bad = run('main', 'spec-sync/main');
    assert.equal(bad.status, 1, bad.stdout + bad.stderr);
    assert.match(bad.stdout, /is itself a configured base branch/);
    assert.equal(run('main', 'stable/10').status, 0);
  });
});

// An auto-merge pass that read a spec-sync PR before publish retitled or pushed it, and
// queued it after, would merge it under a title that no longer matches its content.
describe('publish and auto-merge concurrency', { skip: !hasYq && 'yq is not installed' }, () => {
  it('shares one queued concurrency group with the auto-merge evaluator', () => {
    const read = (file, job) => JSON.parse(execFileSync('yq', ['-o=json', `.jobs.${job}.concurrency`,
      path.join(ROOT, '.github/workflows', file)], { encoding: 'utf8' }));
    const publish = read('sdk-spec-sync.yml', 'publish');
    const evaluator = read('sdk-agent-auto-merge.yml', 'auto-merge');
    assert.equal(publish.group, evaluator.group);
    for (const c of [publish, evaluator]) {
      // A new run must queue behind a pending one rather than cancel it.
      assert.equal(c.queue, 'max');
      assert.equal(c['cancel-in-progress'], false);
    }
  });
});
