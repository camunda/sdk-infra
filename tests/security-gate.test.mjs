// Tests for .github/scripts/security-gate.mjs, the decision logic behind
// .github/workflows/sdk-security-gate.yml. A bug here either lets a release
// through with open alerts or blocks every SDK's release, so the policy is
// exercised directly.
//
// Uses node:test (zero dependencies). Run with: node --test tests/

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  findMissingManifests,
  analysisCoverage,
  checkOverride,
  collectCodeScanning,
  evaluate,
  movedPast,
  sarifAlerts,
  severityFromScore,
} from "../.github/scripts/security-gate.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.resolve(__dirname, "../.github/scripts/security-gate.mjs");

const SHA = "a".repeat(40);
const PREV = "b".repeat(40);
const NEXT = "c".repeat(40);
const OLDER = "d".repeat(40);
const T0 = Date.parse("2026-12-01T00:00:00Z");
// SHA's history, newest first, excluding SHA itself.
const HISTORY = [PREV, OLDER];

/** A code scanning analysis created `minutes` after T0. */
const analysis = (commit_sha, category, minutes, error = "") => ({
  commit_sha,
  category,
  tool: { name: "CodeQL" },
  created_at: new Date(T0 + minutes * 60_000).toISOString(),
  error,
  id: `${commit_sha.slice(0, 1)}-${category}-${minutes}`,
});

const base = {
  mode: "enforce",
  threshold: "high",
  alertTypes: "code-scanning,dependabot,secret-scanning",
  onMissingCodeScanning: "fail",
  ref: "refs/heads/main",
  sha: SHA,
  today: "2026-12-01",
};
const ok = (alerts = []) => ({ status: "ok", alerts });
const clean = { "code-scanning": ok(), dependabot: ok(), "secret-scanning": ok() };

describe("checkOverride", () => {
  const today = "2026-12-01";

  it("is active with a reason and an expiry within 30 days", () => {
    const o = checkOverride({ reason: "hotfix for CVE-X", expires: "2026-12-31", today });
    assert.equal(o.active, true);
  });

  for (const [name, reason, expires, pattern] of [
    ["expired", "r", "2026-11-30", /expired on 2026-11-30/],
    ["too far ahead", "r", "2027-01-01", /more than 30 days/],
    ["missing reason", "", "2026-12-05", /needs a reason/],
    ["missing expiry", "r", "", /needs an expiry/],
    ["calendar-invalid date", "r", "2027-02-30", /not a valid/],
    ["out-of-range month", "r", "2026-13-01", /not a valid/],
  ]) {
    it(`is inactive when ${name}`, () => {
      const o = checkOverride({ reason, expires, today });
      assert.equal(o.active, false);
      assert.match(o.problem, pattern);
    });
  }
});

describe("analysisCoverage", () => {
  it("is incomplete until every category of the baseline commit has analysed sha", () => {
    const analyses = [analysis(SHA, "js", 30), analysis(PREV, "js", 10), analysis(PREV, "actions", 9)];
    const c = analysisCoverage(analyses, SHA, HISTORY);
    assert.equal(c.complete, false);
    assert.deepEqual(c.missing, ["CodeQL|actions"]);
  });

  it("is complete once all categories have analysed sha", () => {
    const analyses = [analysis(SHA, "actions", 31), analysis(SHA, "js", 30), analysis(PREV, "js", 10), analysis(PREV, "actions", 9)];
    assert.equal(analysisCoverage(analyses, SHA, HISTORY).complete, true);
  });

  it("takes the baseline from sha's ancestors, not from a newer commit's partial run", () => {
    const analyses = [analysis(NEXT, "js", 40), analysis(SHA, "js", 30), analysis(PREV, "js", 10), analysis(PREV, "actions", 9)];
    const c = analysisCoverage(analyses, SHA, HISTORY);
    assert.equal(c.baselineSha, PREV);
    assert.equal(c.complete, false);
  });

  it("ignores a newer commit whose scan finished before sha's", () => {
    const analyses = [analysis(SHA, "js", 30), analysis(NEXT, "js", 25), analysis(PREV, "js", 10), analysis(PREV, "actions", 9)];
    const c = analysisCoverage(analyses, SHA, HISTORY);
    assert.equal(c.baselineSha, PREV);
    assert.deepEqual(c.missing, ["CodeQL|actions"]);
  });

  it("requires every category seen when no ancestor has been analysed", () => {
    const analyses = [analysis(SHA, "js", 30), analysis(NEXT, "actions", 25)];
    assert.deepEqual(analysisCoverage(analyses, SHA, HISTORY).missing, ["CodeQL|actions"]);
  });

  it("does not count a failed analysis as coverage", () => {
    const analyses = [analysis(SHA, "js", 30, "extraction failed"), analysis(PREV, "js", 10)];
    const c = analysisCoverage(analyses, SHA, HISTORY);
    assert.equal(c.complete, false);
    assert.deepEqual(c.failed, ["CodeQL|js: extraction failed"]);
  });

  it("settles a category GitHub failed to process, but a real failure still wins", () => {
    const processing = { ...analysis(SHA, "js", 30, "Unknown Error"), sarif_id: "s1" };
    const c = analysisCoverage([processing, analysis(PREV, "js", 10)], SHA, HISTORY, new Set(["s1"]));
    assert.equal(c.complete, true);
    assert.deepEqual(c.failed, []);
    assert.deepEqual(c.processingFailed, ["CodeQL|js"]);
    // Without the SARIF proof it is an ordinary failure.
    assert.deepEqual(analysisCoverage([processing, analysis(PREV, "js", 10)], SHA, HISTORY).failed, ["CodeQL|js: Unknown Error"]);
    const real = { ...analysis(SHA, "js", 31, "extraction failed"), sarif_id: "s2" };
    const both = analysisCoverage([real, processing, analysis(PREV, "js", 10)], SHA, HISTORY, new Set(["s1"]));
    assert.deepEqual(both.failed, ["CodeQL|js: extraction failed"]);
    assert.deepEqual(both.processingFailed, []);
  });

  it("is incomplete when sha has not been analysed at all", () => {
    assert.equal(analysisCoverage([analysis(PREV, "js", 10)], SHA, HISTORY).complete, false);
  });
});

describe("movedPast", () => {
  it("reports the commit whose analysis now determines the ref's alerts", () => {
    const analyses = [analysis(NEXT, "js", 40), analysis(SHA, "js", 30), analysis(SHA, "actions", 31)];
    assert.deepEqual(movedPast(analyses, SHA, ["CodeQL|js", "CodeQL|actions"]), { moved: NEXT, others: [NEXT], unresolved: [] });
    assert.deepEqual(movedPast(analyses, SHA, ["CodeQL|actions", "CodeQL|go"]), { moved: null, others: [], unresolved: ["CodeQL|go"] });
  });
});

describe("evaluate", () => {
  it("passes when there are no alerts", () => {
    const v = evaluate(base, clean);
    assert.equal(v.blocked, false);
    assert.equal(v.outcome, "passed");
  });

  it("blocks on alerts at or above the threshold and lists them in the summary", () => {
    const v = evaluate(base, {
      ...clean,
      "code-scanning": ok([
        { number: 7, severity: "high", rule: "js/sql-injection", url: "https://x/7" },
        { number: 8, severity: "medium", rule: "js/weak" },
        { number: 9, severity: null, rule: "js/unused-variable" },
      ]),
      dependabot: ok([{ number: 3, severity: "critical", package: "lodash", ghsa: "GHSA-1" }]),
    });
    assert.equal(v.blocked, true);
    assert.deepEqual(v.blocking.map((x) => `${x.type}#${x.number}`), ["code-scanning#7", "dependabot#3"]);
    assert.match(v.summary, /\[#7\]\(https:\/\/x\/7\)/);
    assert.match(v.summary, /1 below threshold, 1 without a security severity/);
  });

  it("blocks on any open secret scanning alert", () => {
    const v = evaluate(base, { ...clean, "secret-scanning": ok([{ number: 1, secretType: "npm token" }]) });
    assert.equal(v.blocked, true);
  });

  it("respects a lower threshold", () => {
    const v = evaluate({ ...base, threshold: "medium" }, { ...clean, "code-scanning": ok([{ number: 8, severity: "medium" }]) });
    assert.equal(v.blocked, true);
  });

  it("blocks when a result never arrived or a check failed for a non-infrastructure reason", () => {
    assert.equal(evaluate(base, { "code-scanning": ok(), dependabot: ok() }).blocked, true);
    const v = evaluate(base, { ...clean, "code-scanning": { status: "error", message: "analysis failed", alerts: [] } });
    assert.equal(v.blocked, true);
    assert.match(v.errors[0], /Code scanning: analysis failed/);
  });

  it("fails open on infrastructure errors but still blocks on alerts it did read", () => {
    const down = { status: "error", infra: true, message: "could not mint an App token (Vault: failure)", alerts: [] };
    const v = evaluate(base, { ...clean, dependabot: down, "secret-scanning": down });
    assert.equal(v.blocked, false);
    assert.equal(v.outcome, "passed");
    assert.equal(v.unchecked.length, 2);
    assert.match(v.summary, /Not checked \(infrastructure error\)[\s\S]*Vault: failure/);
    const withAlert = evaluate(base, { ...clean, dependabot: down, "code-scanning": ok([{ number: 22, severity: "high" }]) });
    assert.equal(withAlert.blocked, true);
  });

  it("passes a skipped check with a warning", () => {
    const v = evaluate(base, { ...clean, dependabot: { status: "skipped", message: "not the default branch", alerts: [] } });
    assert.equal(v.blocked, false);
    assert.match(v.warnings.join(), /not the default branch/);
  });

  it("applies on-missing-code-scanning", () => {
    const results = { ...clean, "code-scanning": { status: "missing", message: "none", alerts: [] } };
    assert.equal(evaluate(base, results).blocked, true);
    const warned = evaluate({ ...base, onMissingCodeScanning: "warn" }, results);
    assert.equal(warned.blocked, false);
    assert.equal(warned.warnings.length, 1);
    assert.equal(evaluate({ ...base, onMissingCodeScanning: "pass" }, results).warnings.length, 0);
  });

  it("reports instead of blocking in report mode", () => {
    const v = evaluate({ ...base, mode: "report" }, { ...clean, dependabot: ok([{ number: 3, severity: "high" }]) });
    assert.equal(v.blocked, false);
    assert.equal(v.outcome, "passed in report mode");
  });

  it("passes under a valid override, and ignores an expired one", () => {
    const results = { ...clean, dependabot: ok([{ number: 3, severity: "high" }]) };
    const overridden = evaluate({ ...base, overrideReason: "hotfix", overrideExpires: "2026-12-10" }, results);
    assert.equal(overridden.blocked, false);
    assert.match(overridden.summary, /under override until 2026-12-10: hotfix/);
    const expired = evaluate({ ...base, overrideReason: "hotfix", overrideExpires: "2026-11-01" }, results);
    assert.equal(expired.blocked, true);
  });

  it("blocks only on runtime-scope Dependabot alerts by default, and lists the rest", () => {
    const dev = { number: 50, severity: "high", package: "tar", scope: "development" };
    const v = evaluate(base, { ...clean, dependabot: ok([dev]) });
    assert.equal(v.blocked, false);
    assert.match(v.summary, /1 in development scope \(not blocking\)/);
    assert.match(v.warnings.join("\n"), /development dependencies, so they do not block: #50 tar/);
    // A runtime alert, or one with no or an unknown scope, still blocks.
    for (const scope of ["runtime", undefined, null, "something-new"]) {
      assert.equal(evaluate(base, { ...clean, dependabot: ok([{ number: 51, severity: "high", scope }]) }).blocked, true, String(scope));
    }
  });

  it("blocks on development-scope alerts when dependabot-scopes includes development", () => {
    const dev = ok([{ number: 50, severity: "critical", package: "tar", scope: "development" }]);
    assert.equal(evaluate({ ...base, dependabotScopes: "runtime, development" }, { ...clean, dependabot: dev }).blocked, true);
  });

  it("does not block on alerts from an ignored manifest, but lists them", () => {
    const site = { number: 60, severity: "high", package: "domutils", scope: "runtime", manifest: "site/package-lock.json" };
    const v = evaluate({ ...base, dependabotIgnoreManifests: "./site/package-lock.json" }, { ...clean, dependabot: ok([site]) });
    assert.equal(v.blocked, false);
    assert.match(v.summary, /1 in ignored manifests \(not blocking\)/);
    assert.match(v.warnings.join("\n"), /dependabot-ignore-manifests, so they do not block: #60 domutils/);
  });

  it("still blocks the same package alerted in a checked manifest", () => {
    const site = { number: 60, severity: "high", package: "domutils", scope: "runtime", manifest: "site/package-lock.json" };
    const root = { ...site, number: 61, manifest: "package-lock.json" };
    const v = evaluate({ ...base, dependabotIgnoreManifests: "site/package-lock.json" }, { ...clean, dependabot: ok([site, root]) });
    assert.equal(v.blocked, true);
    assert.deepEqual(v.blocking.map((a) => a.number), [61]);
  });

  it("blocks an alert with no manifest path, and matches exact paths only", () => {
    const cfg = { ...base, dependabotIgnoreManifests: "site/package-lock.json site/*" };
    for (const manifest of [undefined, null, "", "site/other/package-lock.json", "package-lock.json"]) {
      assert.equal(evaluate(cfg, { ...clean, dependabot: ok([{ number: 62, severity: "high", manifest }]) }).blocked, true, String(manifest));
    }
  });

  it("ignores nothing by default", () => {
    const alert = { number: 63, severity: "high", manifest: "site/package-lock.json" };
    for (const value of [undefined, "", " "]) {
      const v = evaluate({ ...base, dependabotIgnoreManifests: value }, { ...clean, dependabot: ok([alert]) });
      assert.equal(v.blocked, true);
      assert.doesNotMatch(v.summary, /ignored manifests/);
    }
  });

  it("warns about ignored manifests that match no file", () => {
    const v = evaluate({ ...base, dependabotIgnoreManifests: "docs/old-lock.json", missingManifests: ["docs/old-lock.json"] }, clean);
    assert.equal(v.blocked, false);
    assert.match(v.warnings.join("\n"), /'docs\/old-lock.json' matches no file/);
    const calls = [];
    const api = (args) => { calls.push(args[0]); return args[0].includes("gone") ? { ok: false, status: 404 } : args[0].includes("flaky") ? { ok: false, status: 500 } : { ok: true }; };
    assert.deepEqual(findMissingManifests({ repo: "o/r", sha: "abc", manifests: ["site/package-lock.json", "gone.json", "flaky.json"], api }), ["gone.json"]);
    assert.equal(calls[0], "repos/o/r/contents/site/package-lock.json?ref=abc");
    assert.deepEqual(findMissingManifests({ repo: "o/r", sha: "abc", manifests: [], api }), []);
  });

  it("fails closed on invalid dependabot-scopes", () => {
    assert.equal(evaluate({ ...base, dependabotScopes: "runtim" }, clean).blocked, true);
    assert.equal(evaluate({ ...base, dependabotScopes: " " }, clean).blocked, true);
  });

  it("passes a superseded run without counting code scanning, but other types still block", () => {
    const superseded = { status: "superseded", supersededBy: "c".repeat(40), message: "superseded", alerts: [] };
    const v = evaluate(base, { ...clean, "code-scanning": superseded });
    assert.equal(v.blocked, false);
    assert.equal(v.superseded, true);
    assert.equal(v.outcome, "superseded");
    assert.match(v.summary, /\| Code scanning \| superseded by c{12}/);
    const dep = ok([{ number: 9, severity: "critical", package: "x", scope: "runtime" }]);
    const both = evaluate(base, { ...clean, "code-scanning": superseded, dependabot: dep });
    assert.equal(both.blocked, true);
    assert.equal(both.superseded, true);
  });

  it("describes a code scanning alert with its rule, location, finding and first-seen date", () => {
    const alert = {
      number: 28, severity: "high", rule: "js/polynomial-redos", url: "https://x/28",
      description: "Polynomial regular expression used on uncontrolled data",
      path: "src/a.ts", line: 677, message: "May run slow on '/'.", firstSeen: "2026-12-12T20:02:33Z",
    };
    const v = evaluate(base, { ...clean, "code-scanning": ok([alert]) });
    assert.equal(v.blocked, true);
    assert.match(v.summary, /js\/polynomial-redos \(Polynomial regular expression used on uncontrolled data\) at src\/a\.ts:677\. May run slow on '\/'\. First seen 2026-12-12 20:02 UTC\./);
    // Older results without the extra fields still read as before.
    const bare = evaluate(base, { ...clean, "code-scanning": ok([{ number: 7, severity: "high", rule: "js/x", path: "src/b.ts" }]) });
    assert.match(bare.summary, /\| js\/x in src\/b\.ts \|/);
  });

  it("fails closed on invalid configuration", () => {
    assert.equal(evaluate({ ...base, mode: "reprot" }, clean).blocked, true);
    assert.equal(evaluate({ ...base, threshold: "severe" }, clean).blocked, true);
    assert.equal(evaluate({ ...base, alertTypes: "codescanning" }, clean).blocked, true);
  });
});

describe("collectCodeScanning", () => {
  const alertsPage = [[{ number: 4, rule: { id: "js/xss", security_severity_level: "high" }, html_url: "u" }]];
  const at = (minutes) => ({ committer: { date: new Date(T0 + minutes * 60_000).toISOString() } });
  // Committer dates (minutes after T0) for SHA and its history.
  const DATES = { [SHA]: 20, [PREV]: 0, [OLDER]: -200 };

  /**
   * `polls` is one list of analyses (newest first) per poll; a poll's list is
   * served 100 per page. The last entry is reused for the re-check made after
   * listing alerts.
   */
  function fakeApi(polls, dates = DATES, compare = { ok: true, data: { status: "ahead" } }, head = NEXT) {
    const calls = [];
    let poll = -1;
    const api = (args) => {
      const path = args.at(-1);
      calls.push(path);
      if (path.includes("/commits?")) return { ok: true, data: [SHA, ...HISTORY].map((sha) => ({ sha, commit: at(dates[sha]) })) };
      if (path.includes("/compare/")) return typeof compare === "function" ? compare(path) : compare;
      if (path.includes("/git/ref/")) return { ok: true, data: { object: { sha: head } } };
      if (path.includes("/alerts")) return { ok: true, data: alertsPage };
      const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
      if (page === 1) poll = Math.min(poll + 1, polls.length - 1);
      const list = polls[poll];
      if (!Array.isArray(list)) return list;
      return { ok: true, data: list.slice((page - 1) * 100, page * 100) };
    };
    return { api, calls };
  }
  const opts = { repo: "camunda/x", ref: "refs/heads/main", sha: SHA, pollSeconds: 1, wait: async () => {} };
  const done = [analysis(SHA, "js", 30), analysis(PREV, "js", 10), analysis(OLDER, "js", -100)];

  it("keeps the rule description, location, finding and first-seen date of each alert", async () => {
    const detailed = [[{
      number: 28,
      created_at: "2026-12-12T20:02:33Z",
      html_url: "u28",
      rule: { id: "js/polynomial-redos", security_severity_level: "high", description: "Polynomial regular expression used on uncontrolled data" },
      most_recent_instance: {
        location: { path: "src/a.ts", start_line: 677 },
        message: { text: "May run slow on '/'.\nMay run slow on '/'.\nMay run slow on '/'." },
      },
    }]];
    const { api } = fakeApi([done]);
    const r = await collectCodeScanning({ ...opts, waitMinutes: 0, api: (args) => (args.at(-1).includes("/alerts") ? { ok: true, data: detailed } : api(args)) });
    assert.deepEqual(r.alerts, [{
      number: 28, severity: "high", rule: "js/polynomial-redos", url: "u28",
      description: "Polynomial regular expression used on uncontrolled data",
      path: "src/a.ts", line: 677, message: "May run slow on '/'.", firstSeen: "2026-12-12T20:02:33Z",
    }]);
  });

  it("waits for the commit's analysis, then lists the ref's open alerts", async () => {
    const { api, calls } = fakeApi([[analysis(PREV, "js", 10), analysis(OLDER, "js", -100)], done]);
    const r = await collectCodeScanning({ ...opts, waitMinutes: 5, api });
    assert.equal(r.status, "ok", r.message);
    assert.deepEqual(r.alerts, [{ number: 4, severity: "high", rule: "js/xss", url: "u" }]);
    // Two polls, then the recheck after listing alerts.
    assert.equal(calls.filter((c) => c.includes("&page=1")).length, 3);
  });

  it("pages back until it finds an older analysis of the commit", async () => {
    const filler = Array.from({ length: 150 }, (_, i) => analysis(NEXT, "js", 200 - i));
    const { api, calls } = fakeApi([[...filler, ...done]]);
    const r = await collectCodeScanning({ ...opts, waitMinutes: 0, api });
    assert.ok(calls.some((c) => c.includes("&page=2")));
    // The ref has since moved on to NEXT, which only warns with waiting disabled.
    assert.equal(r.status, "ok");
    assert.match(r.message, /moved on to c{12}/);
  });

  it("pages back past the baseline's commit date to see all of its categories", async () => {
    // A rerun of the baseline's js scan is far newer than its actions scan,
    // which only appears on page 2.
    const filler = Array.from({ length: 98 }, (_, i) => analysis("e".repeat(40), "js", 189 - 2 * i));
    const page1 = [analysis(SHA, "js", 200), analysis(PREV, "js", 190), ...filler];
    const page2 = [analysis(PREV, "actions", -100), analysis(PREV, "js", -110)];
    const { api, calls } = fakeApi([[...page1, ...page2]], { ...DATES, [SHA]: 100, [PREV]: -300 });
    const r = await collectCodeScanning({ ...opts, waitMinutes: 0, api });
    assert.ok(calls.some((c) => c.includes("&page=2")));
    assert.match(r.message, /has not been analysed by CodeQL\|actions/);
  });

  it("fails closed when the page cap stops it proving which categories are required", async () => {
    const flood = Array.from({ length: 1000 }, (_, i) => analysis(NEXT, "js", 5000 - i));
    const { api } = fakeApi([[analysis(SHA, "js", 6000), ...flood]]);
    const r = await collectCodeScanning({ ...opts, waitMinutes: 5, api });
    assert.equal(r.status, "error");
    assert.match(r.message, /do not reach back far enough/);
  });

  it("fails closed when the ref moved past the commit before alerts were read", async () => {
    const { api } = fakeApi([done, [analysis(NEXT, "js", 40), ...done]]);
    const r = await collectCodeScanning({ ...opts, waitMinutes: 5, api });
    assert.equal(r.status, "error");
    assert.match(r.message, /moved on to c{12}/);
  });

  it("fails closed when the recheck cannot find a checked category's latest analysis", async () => {
    const { api } = fakeApi([done, [analysis(NEXT, "other", 40)]]);
    const r = await collectCodeScanning({ ...opts, waitMinutes: 5, api });
    assert.equal(r.status, "error");
    assert.match(r.message, /could not establish the latest analysis/);
  });

  it("errors at once when the commit's analysis failed", async () => {
    const { api } = fakeApi([[analysis(SHA, "js", 30, "out of memory"), analysis(PREV, "js", 10)]]);
    const r = await collectCodeScanning({ ...opts, waitMinutes: 5, api });
    assert.equal(r.status, "error");
    assert.match(r.message, /out of memory/);
  });

  describe("when GitHub fails to process an analysis of the commit", () => {
    const failedGo = { ...analysis(SHA, "go", 30, "Unknown Error"), sarif_id: "go-sarif" };
    const list = [failedGo, analysis(SHA, "js", 29), analysis(PREV, "go", 10), analysis(PREV, "js", 9), analysis(OLDER, "go", -100)];
    const withSarif = (sarif) => {
      const { api, calls } = fakeApi([list]);
      return {
        calls,
        api: (args) => {
          if (!args.at(-1).includes("/code-scanning/sarifs/")) return api(args);
          calls.push(args.at(-1));
          return sarif;
        },
      };
    };

    it("falls back to the category's latest successful analysis without waiting, and still blocks on alerts", async () => {
      const { api, calls } = withSarif({ ok: true, data: { processing_status: "complete", errors: null } });
      const r = await collectCodeScanning({ ...opts, waitMinutes: 20, api, now: () => T0 });
      assert.equal(r.status, "ok", r.message);
      assert.equal(r.alerts.length, 1, "the alerts it read still count");
      assert.match(r.message, /GitHub failed to process the code scanning results of a{12} \(CodeQL\|go: Unknown Error\)/);
      assert.match(r.message, /latest successful analyses of refs\/heads\/main are of b{12}, an ancestor[\s\S]*not checked/);
      assert.ok(calls.some((c) => c.endsWith("/code-scanning/sarifs/go-sarif")));
      // No waiting: one poll, then the recheck.
      assert.equal(calls.filter((c) => c.includes("&page=1")).length, 2);
    });

    it("keeps paging the recheck for a failure first seen there, to find its fallback analysis", async () => {
      let t = 0;
      // go has not analysed the commit when the wait times out; the recheck then
      // shows GitHub failed to process it, and go's ancestor analysis sits on page 2.
      const polled = [analysis(SHA, "js", 30), analysis(PREV, "go", 10), analysis(PREV, "js", 9), analysis(OLDER, "js", -100)];
      const filler = Array.from({ length: 96 }, (_, i) => analysis("e".repeat(40), "other", 28 - i * 0.01));
      const recheck = [failedGo, analysis(SHA, "js", 30), ...filler, analysis(PREV, "js", 9), analysis(OLDER, "js", -100), analysis(PREV, "go", 10)];
      const { api: listApi, calls } = fakeApi([polled, recheck]);
      const api = (args) => (args.at(-1).includes("/code-scanning/sarifs/") ? { ok: true, data: { processing_status: "complete", errors: null } } : listApi(args));
      const r = await collectCodeScanning({ ...opts, waitMinutes: 1, api, now: () => (t += 60_000) });
      assert.ok(calls.some((c) => c.includes("&page=2")), "the recheck must page on to find go's latest successful analysis");
      assert.equal(r.status, "ok", r.message);
      assert.match(r.message, /GitHub failed to process[\s\S]*an ancestor/);
    });

    it("pages the recheck until every expected category's fallback is found, not just the checked ones", async () => {
      let t = 0;
      // go: GitHub failed to process it. actions: never analysed the commit (timeout);
      // its ancestor analysis sits on page 2 of the recheck.
      const polled = [failedGo, analysis(SHA, "js", 30), analysis(PREV, "actions", 11), analysis(PREV, "go", 10), analysis(PREV, "js", 9), analysis(OLDER, "js", -100)];
      const filler = Array.from({ length: 95 }, (_, i) => analysis("e".repeat(40), "other", 28 - i * 0.01));
      const recheck = [failedGo, analysis(SHA, "js", 30), ...filler, analysis(PREV, "go", 10), analysis(PREV, "js", 9), analysis(OLDER, "js", -100), analysis(PREV, "actions", 11)];
      const { api: listApi, calls } = fakeApi([polled, recheck]);
      const api = (args) => (args.at(-1).includes("/code-scanning/sarifs/") ? { ok: true, data: { processing_status: "complete", errors: null } } : listApi(args));
      const r = await collectCodeScanning({ ...opts, waitMinutes: 1, api, now: () => (t += 60_000) });
      assert.ok(calls.some((c) => c.includes("&page=2")), "the recheck must page on to find actions' latest successful analysis");
      assert.equal(r.status, "ok", r.message);
      assert.match(r.message, /did not finish[\s\S]*an ancestor/);
    });

    it("still blocks when the upload itself reports the failure", async () => {
      const { api } = withSarif({ ok: true, data: { processing_status: "failed", errors: ["unsuccessful execution"] } });
      const r = await collectCodeScanning({ ...opts, waitMinutes: 20, api, now: () => T0 });
      assert.equal(r.status, "error");
      assert.match(r.message, /failed to analyse[\s\S]*Unknown Error/);
    });

    it("still blocks when the upload status cannot be read", async () => {
      const { api } = withSarif({ ok: false, message: "HTTP 500" });
      const r = await collectCodeScanning({ ...opts, waitMinutes: 20, api, now: () => T0 });
      assert.equal(r.status, "error");
      assert.notEqual(r.infra, true);
    });

    it("still fails closed when that category's latest successful analysis is of an unrelated commit", async () => {
      // Not a push to the ref, so a newer commit cannot supersede this run.
      const { api: base } = withSarif({ ok: true, data: { processing_status: "complete", errors: [] } });
      const moved = [analysis(NEXT, "go", 40), ...list];
      const { api: listApi } = fakeApi([list, moved]);
      const api = (args) => (args.at(-1).includes("/code-scanning/sarifs/") ? base(args) : listApi(args));
      const r = await collectCodeScanning({ ...opts, waitMinutes: 20, api, now: () => T0 });
      assert.equal(r.status, "error");
      assert.match(r.message, /moved on to c{12}/);
    });
  });

  it("falls back to the ref's latest analysis when the commit's does not arrive in time", async () => {
    let t = 0;
    const { api } = fakeApi([[analysis(PREV, "js", 10), analysis(OLDER, "js", -100)]]);
    const r = await collectCodeScanning({ ...opts, waitMinutes: 1, api, now: () => (t += 60_000) });
    // The ref's open alerts are still read and can block.
    assert.equal(r.status, "ok");
    assert.equal(r.alerts.length, 1);
    assert.match(r.message, /did not finish analysing[\s\S]*not checked/);
  });

  it("on a timeout, still fails closed when a category the commit did analyse has moved on", async () => {
    let t = 0;
    const partial = [analysis(SHA, "js", 30), analysis(PREV, "js", 10), analysis(PREV, "actions", 11)];
    const { api } = fakeApi([partial, [analysis(NEXT, "js", 40), ...partial]]);
    const r = await collectCodeScanning({ ...opts, waitMinutes: 1, api, now: () => (t += 60_000) });
    assert.equal(r.status, "error");
    assert.notEqual(r.infra, true);
    assert.match(r.message, /moved on to c{12}/);
  });

  it("on a timeout, fails closed when the missing category reports a failed analysis during the recheck", async () => {
    let t = 0;
    const partial = [analysis(SHA, "js", 30), analysis(PREV, "js", 10), analysis(PREV, "actions", 11)];
    const { api } = fakeApi([partial, [analysis(SHA, "actions", 35, "extraction failed"), ...partial]]);
    const r = await collectCodeScanning({ ...opts, waitMinutes: 1, api, now: () => (t += 60_000) });
    assert.equal(r.status, "error");
    assert.notEqual(r.infra, true);
    assert.match(r.message, /extraction failed/);
  });

  it("on a timeout with nothing analysed yet, still blocks on a late analysis failure", async () => {
    let t = 0;
    const before = [analysis(PREV, "js", 10), analysis(OLDER, "js", -100)];
    const { api } = fakeApi([before, [analysis(SHA, "js", 35, "extraction failed"), ...before]]);
    const r = await collectCodeScanning({ ...opts, waitMinutes: 1, api, now: () => (t += 60_000) });
    assert.equal(r.status, "error");
    assert.match(r.message, /extraction failed/);
  });

  it("rechecks a window that reaches every analysis of the commit, not just the first page", async () => {
    let t = 0;
    // js analysed the commit; actions timed out, then failed. The failure sits
    // on page 2, behind 100 newer analyses of other commits.
    const partial = [analysis(SHA, "js", 30), analysis(PREV, "js", 10), analysis(PREV, "actions", 11)];
    const filler = Array.from({ length: 99 }, (_, i) => analysis("e".repeat(40), "other", 300 - i));
    const recheck = [analysis(SHA, "js", 301), ...filler, analysis(SHA, "actions", 31, "extraction failed"), ...partial];
    const { api, calls } = fakeApi([partial, recheck]);
    const r = await collectCodeScanning({ ...opts, waitMinutes: 1, api, now: () => (t += 60_000) });
    assert.ok(calls.some((c) => c.includes("&page=2")));
    assert.equal(r.status, "error");
    assert.match(r.message, /extraction failed/);
  });

  it("blocks on a failed analysis seen on a page read before an API error", async () => {
    // Page 1 shows the commit's failed analysis; page 2 errors.
    const page1 = [analysis(SHA, "js", 30, "extraction failed"), ...Array.from({ length: 99 }, (_, i) => analysis(NEXT, "other", 200 - i))];
    const calls = [];
    const api = (args) => {
      const path = args.at(-1);
      calls.push(path);
      if (path.includes("/commits?")) return { ok: true, data: [SHA, ...HISTORY].map((sha) => ({ sha, commit: at(DATES[sha]) })) };
      if (/[?&]page=2/.test(path)) return { ok: false, status: 502, message: "bad gateway" };
      return { ok: true, data: page1 };
    };
    const r = await collectCodeScanning({ ...opts, waitMinutes: 5, api });
    assert.equal(r.status, "error");
    assert.notEqual(r.infra, true);
    assert.match(r.message, /extraction failed/);
  });

  it("on a timeout, fails closed when a category that finished late has moved on", async () => {
    let t = 0;
    // js analysed the commit in time; actions finished during alert listing
    // and was then superseded by a newer commit.
    const partial = [analysis(SHA, "js", 30), analysis(PREV, "js", 10), analysis(PREV, "actions", 11)];
    const recheck = [analysis(NEXT, "actions", 40), analysis(SHA, "actions", 35), ...partial];
    const { api } = fakeApi([partial, recheck]);
    const r = await collectCodeScanning({ ...opts, waitMinutes: 1, api, now: () => (t += 60_000) });
    assert.equal(r.status, "error");
    assert.match(r.message, /moved on to c{12}/);
  });

  it("blocks on a moved ref seen on a recheck page read before an API error", async () => {
    let poll = 0;
    const page1 = [analysis(NEXT, "js", 40), ...Array.from({ length: 99 }, (_, i) => analysis("e".repeat(40), "other", 39 - i * 0.1))];
    const api = (args) => {
      const path = args.at(-1);
      if (path.includes("/commits?")) return { ok: true, data: [SHA, ...HISTORY].map((sha) => ({ sha, commit: at(DATES[sha]) })) };
      if (path.includes("/alerts")) return { ok: true, data: alertsPage };
      if (/[?&]page=1(&|$)/.test(path)) poll += 1;
      if (poll === 1) return { ok: true, data: done };
      if (/[?&]page=2/.test(path)) return { ok: false, status: 502, message: "bad gateway" };
      return { ok: true, data: page1 };
    };
    const r = await collectCodeScanning({ ...opts, waitMinutes: 5, api });
    assert.equal(r.status, "error");
    assert.match(r.message, /moved on to c{12}/);
  });

  // SARIF of SHA's own js analysis: one finding already listed by ref (js/xss
  // at a.ts:1), one dismissed there, one new, one suppressed, one quality rule.
  const ownSarif = {
    runs: [{
      tool: { driver: { rules: [
        { id: "js/xss", properties: { "security-severity": "6.1" } },
        { id: "js/sql-injection", shortDescription: { text: "SQL injection" }, properties: { "security-severity": "8.8" } },
        { id: "js/unused", properties: {} },
      ] } },
      results: [
        { ruleId: "js/xss", locations: [{ physicalLocation: { artifactLocation: { uri: "a.ts" }, region: { startLine: 1 } } }], message: { text: "xss" }, properties: { "github/alertNumber": 4 } },
        { ruleId: "js/xss", locations: [{ physicalLocation: { artifactLocation: { uri: "d.ts" }, region: { startLine: 3 } } }], message: { text: "dismissed" }, properties: { "github/alertNumber": 5 } },
        { ruleIndex: 1, locations: [{ physicalLocation: { artifactLocation: { uri: "b.ts" }, region: { startLine: 7 } } }], message: { text: "new\nnew" } },
        { ruleId: "js/sql-injection", suppressions: [{ kind: "inSource" }], locations: [{ physicalLocation: { artifactLocation: { uri: "c.ts" }, region: { startLine: 2 } } }] },
        { ruleId: "js/unused", locations: [{ physicalLocation: { artifactLocation: { uri: "e.ts" }, region: { startLine: 4 } } }] },
      ],
    }],
  };
  const listedAlerts = [[{ number: 4, rule: { id: "js/xss", security_severity_level: "high" }, html_url: "u", most_recent_instance: { location: { path: "a.ts", start_line: 1 } } }]];
  const dismissedAlerts = [[{ number: 5, rule: { id: "js/xss" }, most_recent_instance: { location: { path: "d.ts", start_line: 3 } } }]];
  const outOfOrder = (sarif, dismissedRes = { ok: true, data: dismissedAlerts }) => {
    const { api } = fakeApi([done, [analysis(PREV, "js", 40), ...done]]);
    const calls = [];
    return {
      calls,
      api: (args) => {
        const path = args.at(-1);
        if (path.includes("/code-scanning/analyses/")) {
          calls.push(args);
          return sarif;
        }
        if (path.includes("/alerts")) return path.includes("state=dismissed") ? dismissedRes : { ok: true, data: listedAlerts };
        return api(args);
      },
    };
  };

  it("reads the commit's own analysis when an ancestor's analysis finished after the commit's", async () => {
    // Two pushes a minute apart: PREV's scan finished after SHA's, so the
    // ref's alerts describe PREV until the next push. SHA's own results add
    // the findings new in it.
    const { api, calls } = outOfOrder({ ok: true, data: ownSarif });
    const r = await collectCodeScanning({ ...opts, waitMinutes: 5, api });
    assert.equal(r.status, "ok", r.message);
    assert.match(r.message, /an ancestor of a{12} whose scan finished out of order; for CodeQL\|js the gate also read a{12}'s own analysis/);
    assert.doesNotMatch(r.message, /not checked/);
    assert.deepEqual(calls[0], ["-H", "Accept: application/sarif+json", `repos/camunda/x/code-scanning/analyses/a-js-30`]);
    assert.equal(r.alerts.length, 3, JSON.stringify(r.alerts));
    assert.equal(r.alerts[0].number, 4, "the ancestor's alerts still block");
    assert.deepEqual(r.alerts[1], { severity: "high", rule: "js/sql-injection", description: "SQL injection", path: "b.ts", line: 7, message: "new", commit: SHA, category: "js" });
    assert.equal(r.alerts[2].severity, null, "quality rules carry no severity");
    const verdict = evaluate({ ...base, alertTypes: "code-scanning" }, { "code-scanning": r });
    assert.deepEqual(verdict.errors, []);
    assert.ok(verdict.blocked);
    assert.ok(verdict.blocking.some((a) => a.rule === "js/sql-injection" && a.path === "b.ts"), "the commit's own new finding blocks");
  });

  it("keeps a finding whose suppressions are all rejected", async () => {
    const sarif = { runs: [{ tool: ownSarif.runs[0].tool, results: [
      { ruleId: "js/sql-injection", suppressions: [{ kind: "external", status: "rejected" }], locations: [{ physicalLocation: { artifactLocation: { uri: "c.ts" }, region: { startLine: 2 } } }] },
      { ruleId: "js/sql-injection", suppressions: [{ kind: "external", status: "rejected" }, { kind: "inSource" }], locations: [{ physicalLocation: { artifactLocation: { uri: "f.ts" }, region: { startLine: 2 } } }] },
      { ruleId: "js/sql-injection", suppressions: [{ kind: "external", status: "underReview" }], locations: [{ physicalLocation: { artifactLocation: { uri: "g.ts" }, region: { startLine: 2 } } }] },
    ] }] };
    const alerts = sarifAlerts(sarif).map((a) => a.path);
    assert.deepEqual(alerts, ["c.ts"]);
  });

  it("keeps the highest severity when deduplicating the commit's own findings", async () => {
    // Listed alert 4 is high; the commit rates it critical. An unnumbered
    // finding repeating it is rated critical too, and two copies of a new
    // finding keep the higher severity.
    const loc = (uri, line) => [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: line } } }];
    const sarif = { runs: [{ tool: { driver: { rules: [
      { id: "js/xss", properties: { "security-severity": "9.5" } },
      { id: "js/low", properties: { "security-severity": "5" } },
      { id: "js/hi", properties: { "security-severity": "9.5" } },
    ] } }, results: [
      { ruleId: "js/xss", locations: loc("a.ts", 1), properties: { "github/alertNumber": 4 } },
      { ruleId: "js/low", locations: loc("h.ts", 1), properties: { "github/alertNumber": 7 } },
      { ruleId: "js/hi", locations: loc("h.ts", 1), properties: { "github/alertNumber": 7 } },
      { ruleId: "js/xss", locations: loc("d.ts", 3), properties: { "github/alertNumber": 5 } },
    ] }] };
    const { api } = outOfOrder({ ok: true, data: sarif });
    const r = await collectCodeScanning({ ...opts, waitMinutes: 5, api });
    const own = r.alerts.filter((a) => a.commit === SHA);
    assert.deepEqual(own.map((a) => [a.number, a.severity]), [[4, "critical"], [7, "critical"]], "dismissed alert 5 stays dropped");
  });

  it("keeps a new finding at a dismissed alert's rule and location", async () => {
    // Same rule, path and line as dismissed alert 5, but a different alert
    // (or none yet): location alone does not prove it was dismissed.
    for (const properties of [{ "github/alertNumber": 9 }, undefined]) {
      const sarif = { runs: [{ tool: ownSarif.runs[0].tool, results: [
        { ruleId: "js/xss", locations: [{ physicalLocation: { artifactLocation: { uri: "d.ts" }, region: { startLine: 3 } } }], message: { text: "new here" }, properties },
      ] }] };
      const { api } = outOfOrder({ ok: true, data: sarif });
      const r = await collectCodeScanning({ ...opts, waitMinutes: 5, api });
      assert.equal(r.status, "ok", r.message);
      assert.equal(r.alerts.length, 2, JSON.stringify(r.alerts));
      assert.equal(r.alerts[1].path, "d.ts");
    }
  });

  it("falls back with a warning when the commit's own results cannot be read", async () => {
    const { api } = outOfOrder({ ok: false, status: 500, message: "boom" });
    const r = await collectCodeScanning({ ...opts, waitMinutes: 5, api });
    assert.equal(r.status, "ok", r.message);
    assert.equal(r.alerts.length, 1, "the ancestor's alerts still block");
    assert.match(r.message, /latest successful analyses of refs\/heads\/main are of b{12}, an ancestor[\s\S]*not checked/);
  });

  it("falls back with a warning when the dismissed alerts cannot be listed", async () => {
    const { api } = outOfOrder({ ok: true, data: ownSarif }, { ok: false, status: 500, message: "boom" });
    const r = await collectCodeScanning({ ...opts, waitMinutes: 5, api });
    assert.equal(r.status, "ok", r.message);
    assert.deepEqual(r.alerts.filter((a) => a.commit === SHA), [], "no own findings are added");
    assert.equal(r.alerts.length, 1, "the ancestor's alerts still block");
    assert.equal(r.alerts[0].number, 4);
    assert.match(r.message, /an ancestor[\s\S]*not checked/);
  });

  const pushRun = { runEvent: "push", runRef: "refs/heads/main" };

  it("reports superseded when a push run's branch moved on to a descendant", async () => {
    const { api, calls } = fakeApi([done, [analysis(NEXT, "js", 40), ...done]]);
    const r = await collectCodeScanning({ ...opts, ...pushRun, waitMinutes: 5, api });
    assert.equal(r.status, "superseded", r.message);
    assert.equal(r.supersededBy, NEXT);
    assert.deepEqual(r.alerts, []);
    assert.ok(calls.some((c) => c.includes(`/compare/${SHA}...${NEXT}`)));
  });

  it("still fails closed on a moved ref outside a push to that branch", async () => {
    for (const run of [{ runEvent: "workflow_dispatch", runRef: "refs/heads/main" }, { runEvent: "push", runRef: "refs/tags/v1.2.3" }, {}]) {
      const { api } = fakeApi([done, [analysis(NEXT, "js", 40), ...done]]);
      const r = await collectCodeScanning({ ...opts, ...run, waitMinutes: 5, api });
      assert.equal(r.status, "error", JSON.stringify(run));
      assert.match(r.message, /moved on to c{12}/);
    }
  });

  it("still fails closed when the newer commit is not a descendant, or the compare fails", async () => {
    for (const compare of [{ ok: true, data: { status: "diverged" } }, { ok: false, status: 502, message: "bad gateway" }]) {
      const { api } = fakeApi([done, [analysis(NEXT, "js", 40), ...done]], DATES, compare);
      const r = await collectCodeScanning({ ...opts, ...pushRun, waitMinutes: 5, api });
      assert.equal(r.status, "error");
      assert.match(r.message, /moved on to c{12}/);
    }
  });

  it("still fails closed when the branch head no longer descends from the commit", async () => {
    // The branch was reset back to SHA after NEXT was analysed: NEXT's analysis
    // lingers, but no newer push exists to publish anything.
    const { api } = fakeApi([done, [analysis(NEXT, "js", 40), ...done]], DATES, undefined, SHA);
    const reset = await collectCodeScanning({ ...opts, ...pushRun, waitMinutes: 5, api });
    assert.equal(reset.status, "error");
    assert.match(reset.message, /moved on to c{12}/);
    // Or it was reset to a commit that does not descend from SHA.
    const other = "f".repeat(40);
    const cmp = (path) => ({ ok: true, data: { status: path.endsWith(`...${other}`) ? "diverged" : "ahead" } });
    const { api: api2 } = fakeApi([done, [analysis(NEXT, "js", 40), ...done]], DATES, cmp, other);
    assert.equal((await collectCodeScanning({ ...opts, ...pushRun, waitMinutes: 5, api: api2 })).status, "error");
  });

  it("does not supersede from a partial recheck that left a category unresolved", async () => {
    // SHA was analysed by js and actions. The recheck's first page shows a
    // descendant for js only, then the API fails before actions is found.
    const both = [analysis(SHA, "js", 30), analysis(SHA, "actions", 31), analysis(PREV, "js", 10), analysis(PREV, "actions", 11)];
    const page1 = [analysis(NEXT, "js", 40), ...Array.from({ length: 99 }, (_, i) => analysis("e".repeat(40), "other", 39 - i * 0.1))];
    let poll = 0;
    const api = (args) => {
      const path = args.at(-1);
      if (path.includes("/commits?")) return { ok: true, data: [SHA, ...HISTORY].map((sha) => ({ sha, commit: at(DATES[sha]) })) };
      if (path.includes("/alerts")) return { ok: true, data: alertsPage };
      if (path.includes("/compare/")) return { ok: true, data: { status: "ahead" } };
      if (path.includes("/git/ref/")) return { ok: true, data: { object: { sha: NEXT } } };
      if (/[?&]page=1(&|$)/.test(path)) poll += 1;
      if (poll === 1) return { ok: true, data: both };
      if (/[?&]page=2/.test(path)) return { ok: false, status: 502, message: "bad gateway" };
      return { ok: true, data: page1 };
    };
    const r = await collectCodeScanning({ ...opts, ...pushRun, waitMinutes: 5, api });
    assert.equal(r.status, "error");
    assert.match(r.message, /moved on to c{12}/);
  });

  it("after a timeout, checks the categories that never analysed the commit before superseding", async () => {
    let t = 0;
    // js analysed SHA then moved to a descendant; actions never analysed SHA
    // and its newest analysis is of diverged history.
    const other = "f".repeat(40);
    const partial = [analysis(SHA, "js", 30), analysis(PREV, "js", 10), analysis(PREV, "actions", 11)];
    const recheck = [analysis(NEXT, "js", 40), analysis(other, "actions", 39), ...partial];
    const cmp = (path) => ({ ok: true, data: { status: path.endsWith(`...${other}`) ? "diverged" : "ahead" } });
    const { api } = fakeApi([partial, recheck], DATES, cmp);
    const r = await collectCodeScanning({ ...opts, ...pushRun, waitMinutes: 1, api, now: () => (t += 60_000) });
    assert.equal(r.status, "error");
    assert.match(r.message, /moved on/);
    // With actions still on the ancestor, the same run is superseded.
    t = 0;
    const { api: api2 } = fakeApi([partial, [analysis(NEXT, "js", 40), ...partial]]);
    assert.equal((await collectCodeScanning({ ...opts, ...pushRun, waitMinutes: 1, api: api2, now: () => (t += 60_000) })).status, "superseded");
  });

  it("treats a mix of an ancestor and a descendant as moved on", async () => {
    const both = [analysis(SHA, "js", 30), analysis(SHA, "actions", 31), analysis(PREV, "js", 10), analysis(PREV, "actions", 11)];
    const recheck = [analysis(NEXT, "actions", 41), analysis(PREV, "js", 40), ...both];
    const { api } = fakeApi([both, recheck]);
    assert.equal((await collectCodeScanning({ ...opts, ...pushRun, waitMinutes: 5, api })).status, "superseded");
    const { api: api2 } = fakeApi([both, recheck]);
    assert.equal((await collectCodeScanning({ ...opts, waitMinutes: 5, api: api2 })).status, "error");
  });

  it("keeps the alerts it read when the freshness recheck fails", async () => {
    const { api } = fakeApi([done, { ok: false, status: 502, message: "bad gateway" }]);
    const r = await collectCodeScanning({ ...opts, waitMinutes: 5, api });
    assert.equal(r.status, "ok");
    assert.equal(r.alerts.length, 1);
    assert.match(r.message, /freshness was not verified/);
    const v = evaluate(base, { ...clean, "code-scanning": r });
    assert.equal(v.blocked, true);
  });

  it("reads the latest analysis with a warning when waiting is disabled", async () => {
    const { api } = fakeApi([[analysis(PREV, "js", 10), analysis(OLDER, "js", -100)]]);
    const r = await collectCodeScanning({ ...opts, waitMinutes: 0, api });
    assert.equal(r.status, "ok");
    assert.match(r.message, /waiting is disabled/);
  });

  it("reports missing when code scanning is not enabled, with a hint for tag refs", async () => {
    const { api } = fakeApi([{ ok: false, status: 403, message: "Code scanning is not enabled for this repository" }]);
    const r = await collectCodeScanning({ ...opts, ref: "refs/tags/v1.2.3", waitMinutes: 5, api });
    assert.equal(r.status, "missing");
    assert.match(r.message, /set the gate's `ref` input/);
  });

  it("reports other API failures as infrastructure errors", async () => {
    const { api } = fakeApi([{ ok: false, status: 500, message: "boom" }]);
    const r = await collectCodeScanning({ ...opts, waitMinutes: 5, api });
    assert.equal(r.status, "error");
    assert.equal(r.infra, true);
  });
});

describe("evaluate CLI", () => {
  it("exits 1 and writes the blocking alert to the step summary", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "security-gate-test-"));
    try {
      const summary = path.join(dir, "summary.md");
      const r = spawnSync(process.execPath, [scriptPath, "evaluate"], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITHUB_STEP_SUMMARY: summary,
          MODE: "enforce",
          THRESHOLD: "high",
          ALERT_TYPES: "dependabot,secret-scanning",
          ON_MISSING_CODE_SCANNING: "fail",
          REF: "main",
          SHA,
          DEPENDABOT_RESULT: JSON.stringify(ok([{ number: 12, severity: "critical", package: "tar" }])),
          SECRET_SCANNING_RESULT: JSON.stringify(ok()),
          COLLECT_RESULT: "success",
        },
      });
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stdout, /::error::Dependabot alert #12/);
      assert.match(readFileSync(summary, "utf8"), /Security gate: blocked[\s\S]*#12 \| critical \| tar/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails open when the collect job failed without producing results", () => {
    const r = spawnSync(process.execPath, [scriptPath, "evaluate"], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        MODE: "enforce",
        THRESHOLD: "high",
        ALERT_TYPES: "secret-scanning",
        ON_MISSING_CODE_SCANNING: "fail",
        REF: "refs/heads/main",
        SHA,
        COLLECT_RESULT: "failure",
      },
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /::warning::Not checked \(infrastructure error\): Secret scanning: the collect job did not complete \(result 'failure'\)/);
  });

  it("treats a collect that reports success without completing as failed", () => {
    // continue-on-error can turn a failed collect's result into success.
    const r = spawnSync(process.execPath, [scriptPath, "evaluate"], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        MODE: "enforce",
        THRESHOLD: "high",
        ALERT_TYPES: "secret-scanning",
        ON_MISSING_CODE_SCANNING: "fail",
        REF: "refs/heads/main",
        SHA,
        COLLECT_RESULT: "success",
      },
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Not checked \(infrastructure error\): Secret scanning: the collect job did not complete/);
  });
});

describe("sarifAlerts", () => {
  it("resolves an indexed rule in the extension its toolComponent names", () => {
    const tool = { driver: { rules: [{ id: "d", properties: {} }] }, extensions: [{ rules: [{ id: "x", properties: { "security-severity": "9.5" } }] }] };
    const a = sarifAlerts({ runs: [{ tool, results: [{ rule: { index: 0, toolComponent: { index: 0 } } }] }] });
    assert.equal(a[0].rule, "x");
    assert.equal(a[0].severity, "critical");
  });

  it("resolves a toolComponent named by name", () => {
    const tool = { driver: { name: "CodeQL", rules: [{ id: "d" }] }, extensions: [{ name: "pack", rules: [{ id: "x", properties: { "security-severity": "8" } }] }] };
    const a = sarifAlerts({ runs: [{ tool, results: [{ ruleId: "x", rule: { index: 0, toolComponent: { name: "pack" } } }] }] });
    assert.equal(a[0].severity, "high");
  });

  it("treats the -1 index sentinel as unspecified", () => {
    const tool = { driver: { name: "CodeQL", rules: [{ id: "d" }] }, extensions: [{ name: "o", rules: [] }, { name: "pack", rules: [{ id: "x", properties: { "security-severity": "9.5" } }] }] };
    const one = (r) => sarifAlerts({ runs: [{ tool, results: [r] }] })[0];
    assert.equal(one({ rule: { index: 0, toolComponent: { name: "pack", index: -1 } } }).severity, "critical");
    assert.equal(one({ ruleId: "x", rule: { index: -1, toolComponent: { name: "pack", index: -1 } } }).severity, "critical");
    assert.equal(one({ ruleId: "x", ruleIndex: -1 }).severity, "critical");
  });

  it("keeps the driver's rule when an extension reuses its ID with a lower score", () => {
    const tool = { driver: { rules: [{ id: "r", properties: { "security-severity": "9.5" } }] }, extensions: [{ rules: [{ id: "r", properties: { "security-severity": "2" } }] }] };
    assert.equal(sarifAlerts({ runs: [{ tool, results: [{ ruleId: "r" }] }] })[0].severity, "critical");
    assert.equal(sarifAlerts({ runs: [{ tool, results: [{ ruleId: "r", ruleIndex: 0 }] }] })[0].severity, "critical");
  });

  it("takes the highest score when only extensions define a bare rule ID", () => {
    const tool = { driver: {}, extensions: [{ rules: [{ id: "r", properties: { "security-severity": "2" } }] }, { rules: [{ id: "r", properties: { "security-severity": "9.1" } }] }] };
    assert.equal(sarifAlerts({ runs: [{ tool, results: [{ ruleId: "r" }] }] })[0].severity, "critical");
  });

  it("maps security-severity scores as GitHub does", () => {
    assert.deepEqual([9.1, 9, 8.9, 7, 6.9, 4, 3.9, 0.1, 0, undefined, "x"].map(severityFromScore),
      ["critical", "critical", "high", "high", "medium", "medium", "low", "low", null, null, null]);
  });

  it("resolves rules from tool extensions", () => {
    const a = sarifAlerts({ runs: [{ tool: { driver: {}, extensions: [{ rules: [{ id: "r", properties: { "security-severity": "9.5" } }] }] }, results: [{ ruleId: "r" }] }] });
    assert.deepEqual(a, [{ severity: "critical", rule: "r" }]);
  });
});
