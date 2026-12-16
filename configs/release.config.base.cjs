// Shared semantic-release base configuration for all Camunda SDK repos.
//
// This provides the branch model and common helper functions. Each SDK repo
// imports this base and appends its language-specific plugins.
//
// Usage:
//   const base = require('@camunda/sdk-infra/configs/release.config.base.cjs');
//   module.exports = {
//     ...base,
//     plugins: [
//       ...base.plugins,
//       ['@semantic-release/npm', { npmPublish: true }],
//       // ... other language-specific plugins
//     ],
//   };
//
// Tag-only releases (nothing is committed or pushed to the release branch;
// semantic-release only tags the commit it ran on):
//   const base = require('@camunda8/sdk-infra/configs/release.config.base.cjs');
//   module.exports = base._helpers.tagOnly({
//     ...base,
//     plugins: [
//       ...base._helpers.plugins({ changelog: false }),
//       ['@semantic-release/npm', { npmPublish: true }],
//       '@semantic-release/github',
//     ],
//   });
//
// Language files carrying the version (package.json, .csproj, pom.xml) are
// stamped in the workspace by the publish step only, so the tag must stay on
// the branch: semantic-release finds the previous release with
// `git tag --merged <branch>`, and a tag on a commit off the branch is invisible
// to the next run.

// ---------------------------------------------------------------------------
// Helper functions (exported for SDK-specific configs to reuse)
// ---------------------------------------------------------------------------

function currentBranchName() {
  if (process.env.GITHUB_REF_NAME) return process.env.GITHUB_REF_NAME;
  try {
    const { execSync } = require('node:child_process');
    return execSync('git rev-parse --abbrev-ref HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
  } catch {
    return '';
  }
}

function stableMajorFromBranch(branch) {
  const m = /^stable\/(\d+)$/.exec(branch);
  return m ? m[1] : null;
}

function stableDistTagForMajor(major) {
  // npm dist-tags must NOT be a valid SemVer version or range.
  // "9" alone is a valid SemVer range, so append "-stable".
  return `${major}-stable`;
}

function envCurrentStableMajor() {
  const v = (process.env.CAMUNDA_SDK_CURRENT_STABLE_MAJOR || '').trim();
  return /^\d+$/.test(v) ? v : null;
}

function maintenanceBranchConfig(branchName, major) {
  return {
    name: branchName,
    range: `${major}.x`,
    channel: stableDistTagForMajor(major),
  };
}

// A breaking change is marked with `!` in the header (`feat!:`, `feat(gen)!:`), and
// only there: a `BREAKING CHANGE:` footer no longer counts. `noteKeywords: null` turns
// footer notes off (an empty list would match any indented body line), and the
// breaking header adds the note the major-release rule and the notes' BREAKING
// CHANGES section read. Shared by the analyzer and the notes generator, so both agree.
const PARSER_OPTS = {
  breakingHeaderPattern: /^(\w*)(?:\((.*)\))?!: (.*)$/,
  noteKeywords: null,
};

// The analysis and notes plugins every SDK shares. `changelog: false` leaves out
// @semantic-release/changelog, whose CHANGELOG.md only reaches the repo through
// a commit to the release branch; tag-only releases rely on GitHub Releases.
function basePlugins({ changelog = true } = {}) {
  return [
    [
      '@semantic-release/commit-analyzer',
      {
        parserOpts: { ...PARSER_OPTS },
        releaseRules: [
          { type: 'feat', release: 'minor' },
          { type: 'fix', release: 'patch' },
          { type: 'perf', release: 'patch' },
          { type: 'revert', release: 'patch' },
          { breaking: true, release: 'major' },
        ],
      },
    ],
    ['@semantic-release/release-notes-generator', { parserOpts: { ...PARSER_OPTS } }],
    ...(changelog ? ['@semantic-release/changelog'] : []),
  ];
}

// Plugins that write to the release branch. A tag-only config must not use them.
const BRANCH_WRITING_PLUGINS = ['@semantic-release/git', '@semantic-release/changelog'];

// Lifecycle keys semantic-release also accepts at the top level of a config, each
// taking plugin entries that override `plugins` for that step.
const LIFECYCLE_STEPS = [
  'verifyConditions', 'analyzeCommits', 'verifyRelease', 'generateNotes',
  'prepare', 'publish', 'addChannel', 'success', 'fail',
];

// The module name of a plugin entry: 'name', ['name', options] or { path: 'name', ... }.
function pluginName(entry) {
  if (Array.isArray(entry)) return pluginName(entry[0]);
  if (entry && typeof entry === 'object') return entry.path;
  return entry;
}

// Returns `config` unchanged, or throws when it would still write to the release
// branch, so a half-migrated config fails when semantic-release loads it rather
// than pushing a commit the branch rules reject.
// True if a plugin reference names `pkg`: the package name, a file inside it, or a
// resolved path such as require.resolve('@semantic-release/git').
function refersTo(ref, pkg) {
  const r = ref.replace(/\\/g, '/');
  return r === pkg || r.startsWith(`${pkg}/`) || r.endsWith(`/${pkg}`) || r.includes(`/${pkg}/`);
}

function tagOnly(config) {
  // A shareable config is merged in after this check runs, so its plugins and
  // lifecycle overrides could not be inspected here.
  const ext = config.extends;
  if (ext !== undefined && ext !== null && !(Array.isArray(ext) && ext.length === 0) && ext !== '') {
    throw new Error('tag-only release config must not use `extends`: the inherited plugins cannot be checked for branch writes.');
  }
  const entries = [config.plugins, ...LIFECYCLE_STEPS.map((step) => config[step])]
    .flatMap((v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]));
  const names = entries.map(pluginName).filter((n) => typeof n === 'string');
  const offending = BRANCH_WRITING_PLUGINS.filter((pkg) => names.some((n) => refersTo(n, pkg)));
  if (offending.length) {
    throw new Error(
      `tag-only release config must not use ${offending.join(', ')}: ` +
        'they commit to the release branch. Use _helpers.plugins({ changelog: false }).',
    );
  }
  return config;
}

function dedupeBranches(branches) {
  const seen = new Set();
  const out = [];
  for (const b of branches) {
    const name = typeof b === 'string' ? b : b?.name;
    if (!name) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(b);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Computed branch context
// ---------------------------------------------------------------------------

const branch = currentBranchName();
const stableMajor = stableMajorFromBranch(branch);
const currentStableMajor = envCurrentStableMajor();
const isOnMain = branch === 'main';
const isOnCurrentStable = Boolean(stableMajor && stableMajor === currentStableMajor);

// ---------------------------------------------------------------------------
// Base config
// ---------------------------------------------------------------------------

module.exports = {
  // Branch model:
  // - main: alpha prereleases (dist-tag: alpha)
  // - stable/<major> (current): stable releases (dist-tag: latest)
  // - stable/<major> (older): maintenance stream (dist-tag: <major>-stable)
  //
  // SDK major version tracks Camunda server minor (server 8.9 → SDK 9.x).
  // The currently promoted stable major is configured via CAMUNDA_SDK_CURRENT_STABLE_MAJOR.
  //
  // semantic-release requires ≥1 "release branch" (no `range`, no `prerelease`).
  // Branch type classification (lib/definitions/branches.js):
  //   `range`      → maintenance
  //   `prerelease` → pre-release
  //   neither      → release
  //
  // The config is evaluated per-branch CI run, so each branch only needs
  // to make sense for its own run. We use the current branch to decide
  // which role each entry plays:
  //
  // On main:
  //   main        → prerelease (alpha)
  //   stable/N    → release branch (satisfies ≥1 constraint)
  //
  // On stable/N (current):
  //   stable/N    → maintenance with range N.x (constrains versions)
  //   main        → release branch (satisfies ≥1 constraint)
  //
  // On stable/N (older):
  //   stable/N    → maintenance with range N.x
  branches: dedupeBranches([
    // main: prerelease when running on main, plain release branch otherwise.
    isOnMain ? { name: 'main', prerelease: 'alpha', channel: 'alpha' } : { name: 'main' },

    // Current stable line: constrained with range when running on it,
    // plain release branch when running from main.
    ...(currentStableMajor
      ? [
          {
            name: `stable/${currentStableMajor}`,
            ...(isOnCurrentStable ? { range: `${currentStableMajor}.x` } : {}),
            channel: 'latest',
          },
        ]
      : []),

    // Any other stable/* branch publishes as a maintenance line.
    ...(stableMajor && stableMajor !== currentStableMajor
      ? [maintenanceBranchConfig(branch, stableMajor)]
      : []),
  ]),

  // Base plugins — SDK repos append language-specific plugins after these.
  plugins: basePlugins(),

  // Export helpers for SDK-specific configs
  _helpers: {
    plugins: basePlugins,
    tagOnly,
    currentBranchName,
    stableMajorFromBranch,
    stableDistTagForMajor,
    envCurrentStableMajor,
    maintenanceBranchConfig,
    dedupeBranches,
    branch,
    stableMajor,
    currentStableMajor,
    isOnMain,
    isOnCurrentStable,
  },
};
