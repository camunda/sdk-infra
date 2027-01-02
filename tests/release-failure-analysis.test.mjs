import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_NOTIFICATION_LENGTH,
  buildAnalysisPayload,
  buildPrBody,
  chunk,
  isTestOnlyChange,
  logTail,
  postMessage,
  writeContext,
} from "../.github/scripts/release-failure-analysis.mjs";

const RUN = "https://github.com/camunda/x/actions/runs/1";

test("logTail keeps the last lines without timestamps, colours or trailing blanks", () => {
  const log = ["2026-12-15T01:02:03.4567890Z one", "2026-12-15T01:02:03.4567890Z \u001b[31mtwo\u001b[0m", "three", "", ""].join("\n");
  assert.equal(logTail(log, { lines: 2 }), "two\nthree");
  assert.equal(logTail("x".repeat(20), { maxLength: 5 }), "xxxx…");
});

test("chunk splits on lines and never cuts an escaped entity", () => {
  assert.deepEqual(chunk("aa\nbb\ncc", 5), ["aa\nbb", "cc"]);
  const parts = chunk(`${"a".repeat(8)}&amp;b`, 10);
  assert.equal(parts.join(""), `${"a".repeat(8)}&amp;b`);
  for (const p of parts) assert.doesNotMatch(p, /&[a-z]{0,3}$/);
});

test("the analysis is escaped so it cannot mention or link", () => {
  const payload = buildAnalysisPayload({
    analysis: "*Cause:* <!channel> and <https://evil|click> @here",
    analyseResult: "success",
    fix: "none",
    runUrl: RUN,
    repoName: "orchestration-cluster-api-js",
    refName: "main",
    threaded: true,
  });
  const text = payload.blocks.map((b) => b.text?.text ?? "").join("\n");
  assert.match(text, /&lt;!channel&gt;/);
  assert.match(text, /&lt;https:\/\/evil\|click&gt;/);
  assert.match(text, /@\u2060here/);
  assert.equal(payload.link_names, false);
  assert.equal(payload.parse, "none");
  // parse: "none" does not reach blocks; verbatim stops bare URLs auto-linking.
  for (const b of payload.blocks) {
    for (const t of b.type === "context" ? b.elements : [b.text]) assert.equal(t.verbatim, true);
  }
});

test("a threaded reply omits the repo context, a standalone message names it", () => {
  const base = { analysis: "x", analyseResult: "success", fix: "none", runUrl: RUN, repoName: "repo-a", refName: "stable/10" };
  const threaded = buildAnalysisPayload({ ...base, threaded: true });
  const standalone = buildAnalysisPayload({ ...base, threaded: false });
  assert.doesNotMatch(threaded.blocks[0].text.text, /repo-a/);
  assert.match(standalone.blocks[0].text.text, /`repo-a` on `stable\/10`/);
  assert.match(standalone.blocks[0].text.text, new RegExp(`<${RUN}\\|run>`));
});

test("a missing analysis says so and links the run", () => {
  const p = buildAnalysisPayload({ analysis: "", analyseResult: "failure", fix: "error", runUrl: RUN, threaded: true });
  assert.match(p.blocks[1].text.text, /did not complete/);
});

test("the fix outcome is reported", () => {
  const ctx = (extra) => {
    const p = buildAnalysisPayload({ analysis: "x", analyseResult: "success", runUrl: RUN, threaded: true, ...extra });
    return p.blocks.filter((b) => b.type === "context").map((b) => b.elements[0].text).join("");
  };
  assert.match(ctx({ fix: "opened", prUrl: "https://github.com/camunda/x/pull/9" }), /Opened a draft fix: <https:\/\/github.com\/camunda\/x\/pull\/9\|camunda\/x\/pull\/9>/);
  assert.match(ctx({ fix: "existing", existingPrUrl: "https://github.com/camunda/x/pull/8" }), /still open/);
  assert.match(ctx({ fix: "failed-checks", fixReason: "the verify commands failed on it" }), /did not open a PR: the verify commands failed/);
  assert.equal(ctx({ fix: "none" }), "");
  assert.equal(ctx({ fix: "disabled" }), "");
});

test("a long analysis is bounded and split into sections Slack accepts", () => {
  const p = buildAnalysisPayload({ analysis: "line\n".repeat(5000), analyseResult: "success", fix: "none", runUrl: RUN, threaded: true });
  for (const b of p.blocks) if (b.text) assert.ok(b.text.text.length <= 3000);
  const total = p.blocks.slice(1).reduce((n, b) => n + (b.text?.text.length ?? 0), 0);
  assert.ok(total <= 6100, `analysis length ${total}`);
});

test("the PR body fences the analysis beyond any backtick run in it", () => {
  const body = buildPrBody({ analysis: "Closes #1 @someone ````x````", runUrl: RUN, base: "main" });
  assert.match(body, /\n`{5}text\nCloses #1 @someone ````x````\n`{5}\n/);
  assert.match(buildPrBody({ analysis: "", runUrl: RUN, base: "main" }), /\n```text\n\(no analysis written\)\n```\n/);
});

// Paths from each SDK repo that can get a fix PR.
const LAYOUTS = {
  js: {
    tests: ["tests/auth.test.ts", "tests/fixtures/server.ts", "tests-integration/setup/env.ts", "test-support/bpmn.ts", "src/runtime/retry.test.ts", "src/__tests__/helpers.ts"],
    product: ["src/runtime/retry.ts", "src/spec-metadata.ts", "src/testing.ts"],
    ambiguous: ["vitest.config.ts", "package.json", "hooks/post/800-generate-test-scaffolds.ts"],
  },
  python: {
    tests: ["tests/acceptance/conftest.py", "tests/acceptance/contract_traces/auth.json", "tests/integration/test_worker.py", "conftest.py"],
    product: ["runtime/job_worker.py", "generated/camunda_orchestration_sdk/api/test_connection.py"],
    ambiguous: ["pyproject.toml", "scripts/smoke_test_installed_sdk.py"],
  },
  csharp: {
    tests: ["test/Camunda.Orchestration.Sdk.Tests/RetryTests.cs", "test/Camunda.Orchestration.Sdk.IntegrationTests/Fixtures/Server.cs"],
    product: ["src/Camunda.Orchestration.Sdk/Runtime/Retry.cs"],
    ambiguous: ["Directory.Build.props", "scripts/integration-test.sh"],
  },
  go: {
    tests: ["falcon_test.go", "internal/falcon/link_test.go", "internal/contract/testdata/traces/auth.json", "test/integration/testdata/greet.bpmn"],
    product: ["internal/falcon/link.go", "internal/latest.go", "client/model_contest.go"],
    ambiguous: ["go.mod", "examples/advanced/sdk-test-drive/main.go"],
  },
  rust: {
    tests: ["tests/connection_reuse.rs", "tests/contract/traces/auth.json", "src/runtime/contract_replay_tests.rs", "src/runtime/tests.rs"],
    product: ["src/runtime/falcon.rs", "client/src/models/contests.rs"],
    ambiguous: ["Cargo.toml", "scripts/test_hooks.py"],
  },
  java: {
    tests: ["sdk/src/test/java/io/camunda/orchestration/sdk/RetryTest.java", "sdk-grpc/src/test/resources/logging.properties", "src/test/java/ATest.java"],
    product: ["sdk/src/main/java/io/camunda/orchestration/sdk/TestClock.java", "sdk/src/main/java/io/camunda/test/Foo.java"],
    ambiguous: ["pom.xml", "scripts/api-compat-test.sh"],
  },
};

const workflow = readFileSync(new URL("../.github/workflows/sdk-release-failure-analysis.yml", import.meta.url), "utf8");

test("the layouts cover every language that can get a fix PR", () => {
  const supported = /case "\$LANGUAGE" in ([a-z|]+)\) true/.exec(workflow)[1].split("|");
  assert.deepEqual(Object.keys(LAYOUTS).sort(), supported.sort());
});

for (const [language, { tests, product, ambiguous }] of Object.entries(LAYOUTS)) {
  test(`a fix is test-only when every changed path is a test file: ${language}`, () => {
    for (const p of tests) assert.equal(isTestOnlyChange(language, [p]), true, p);
    assert.equal(isTestOnlyChange(language, tests), true);
    for (const p of [...product, ...ambiguous]) {
      assert.equal(isTestOnlyChange(language, [p]), false, p);
      assert.equal(isTestOnlyChange(language, [...tests, p]), false, `mixed with ${p}`);
    }
    assert.equal(isTestOnlyChange(language, product), false);
  });

  test(`pr-body puts the test-only notice at the top only for a test-only fix: ${language}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "rfa-"));
    const script = fileURLToPath(new URL("../.github/scripts/release-failure-analysis.mjs", import.meta.url));
    const analysis = join(dir, "analysis.md");
    writeFileSync(analysis, "This fix changes product code.");
    const body = (paths) => {
      const changed = join(dir, "changed-paths");
      writeFileSync(changed, paths.map((p) => `${p}\0`).join(""));
      const out = join(dir, "body.md");
      const res = spawnSync(process.execPath, [script, "pr-body", out], {
        encoding: "utf8",
        env: { ...process.env, ANALYSIS_FILE: analysis, CHANGED_PATHS_FILE: changed, LANGUAGE: language, RUN_URL: RUN, GITHUB_REF_NAME: "main" },
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      return readFileSync(out, "utf8");
    };
    const testOnly = body(tests);
    assert.match(testOnly, /^> \[!WARNING\]\n> \*\*This fix changes only test files\.\*\* .*confirm that the product code is correct/);
    assert.match(testOnly, /\n\nProposed by the release failure analysis/);
    for (const paths of [product, [...tests, product[0]]]) assert.match(body(paths), /^Proposed by the release failure analysis/);
  });
}

test("no paths or an unknown language is not a test-only fix", () => {
  assert.equal(isTestOnlyChange("go", []), false);
  for (const l of ["php", "", undefined, "constructor"]) assert.equal(isTestOnlyChange(l, ["tests/a_test.go"]), false);
});

test("publish decides the notice from the diff, including both sides of a rename", () => {
  const publish = workflow.slice(workflow.indexOf("\n  publish:"));
  assert.match(publish, /git diff --name-only --no-renames -z "\$BASE_SHA" "\$sha" > "\$\{RUNNER_TEMP\}\/changed-paths"/);
  assert.match(publish, /CHANGED_PATHS_FILE="\$\{RUNNER_TEMP\}\/changed-paths"/);
  assert.match(publish, /LANGUAGE: \$\{\{ needs\.analyse\.outputs\.language \}\}/);
});

test("the prompt requires ruling out a product defect before a test-only fix", () => {
  const prompt = workflow.slice(workflow.indexOf("cat <<'PROMPT_BODY'"), workflow.indexOf("\n          PROMPT_FOOT\n")).replace(/\s+/g, " ");
  for (const rule of [
    "an intermittent failure: a test defect or a product defect",
    "with evidence from the product code",
    "could a real server, network or user trigger the same behaviour, and would the product's response be acceptable?",
    "or you are not sure, do not commit a test-only fix",
    "Changing a fixture, fake server, timeout or input so that it no longer triggers the behaviour that failed",
    "Check that the test fails without the fix",
    "*Product code:* why it is correct",
    "At most 1500 characters",
  ]) assert.ok(prompt.includes(rule), rule);
  assert.doesNotMatch(prompt, /a flaky test\b/);
});

test("postMessage threads the reply and surfaces Slack errors", async () => {
  let sent;
  const ok = async (_url, init) => {
    sent = JSON.parse(init.body);
    return { json: async () => ({ ok: true, ts: "123.456" }) };
  };
  assert.equal(await postMessage({ token: "t", channel: "C1", threadTs: "1.2", payload: { text: "x" }, fetchImpl: ok }), "123.456");
  assert.deepEqual(sent, { text: "x", channel: "C1", thread_ts: "1.2" });
  await postMessage({ token: "t", channel: "C1", payload: { text: "x" }, fetchImpl: ok });
  assert.equal("thread_ts" in sent, false);
  const bad = async () => ({ json: async () => ({ ok: false, error: "missing_scope", needed: "chat:write", provided: "x" }) });
  await assert.rejects(postMessage({ token: "t", channel: "C1", payload: {}, fetchImpl: bad }), /missing_scope \(needed: chat:write/);
});

test("postMessage gives up on a stalled Slack", async () => {
  // Holds a timer, as a real request holds its socket: AbortSignal.timeout's own
  // timer is unref'd and would not keep the event loop alive on its own.
  const stall = (_url, init) =>
    new Promise((_, reject) => {
      const held = setTimeout(() => reject(new Error("still waiting after 5s")), 5000);
      init.signal?.addEventListener("abort", () => {
        clearTimeout(held);
        reject(init.signal.reason);
      });
    });
  await assert.rejects(postMessage({ token: "t", channel: "C1", payload: {}, fetchImpl: stall, timeoutMs: 20 }), { name: "TimeoutError" });
});

test("writeContext writes the failed jobs, their log tails and the last green commit", () => {
  const dir = mkdtempSync(join(tmpdir(), "rfa-"));
  const jobs = [
    { id: 1, name: "build", conclusion: "success", steps: [] },
    { id: 2, name: "Security gate / gate", conclusion: "failure", steps: [{ name: "Evaluate", conclusion: "failure" }] },
  ];
  const calls = [];
  const api = (path) => {
    calls.push(path);
    if (path.includes("/attempts/")) return { ok: true, text: JSON.stringify([{ jobs }]) };
    if (path.endsWith("/jobs/2/logs")) return { ok: true, text: "2026-12-15T00:00:00Z ##[error]Code scanning alert #28\nlast line\n" };
    if (path.endsWith("/runs/7")) return { ok: true, text: JSON.stringify({ workflow_id: 99, head_branch: "stable/10", created_at: "2026-12-15T00:00:00Z" }) };
    if (path.includes("/workflows/99/runs")) return { ok: true, text: JSON.stringify({ workflow_runs: [{ head_sha: "abc" }] }) };
    return { ok: false, message: "unexpected" };
  };
  const env = { GITHUB_REPOSITORY: "camunda/x", GITHUB_RUN_ID: "7", GITHUB_RUN_ATTEMPT: "1", GITHUB_SERVER_URL: "https://github.com", GITHUB_SHA: "def", GITHUB_REF_NAME: "stable/10" };
  const { lastGreen } = writeContext(dir, { env, api });
  assert.equal(lastGreen, "abc");
  // Only green runs from before the failed one: a newer one would hide the regression.
  assert.ok(calls.some((c) => c.includes("branch=stable%2F10&status=success&created=%3C2026-12-15T00%3A00%3A00Z")), calls.join("\n"));
  assert.equal(calls.filter((c) => c.endsWith("/jobs/2/logs")).length, 1, "each log is fetched once");
  assert.match(readFileSync(join(dir, "summary.txt"), "utf8"), /Job "Security gate \/ gate" failed at step\(s\): "Evaluate"\n    error: Code scanning alert #28/);
  const [log] = readdirSync(join(dir, "logs"));
  assert.equal(log, "01-Security_gate_gate.log");
  assert.equal(readFileSync(join(dir, "logs", log), "utf8"), "##[error]Code scanning alert #28\nlast line\n");
  const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
  assert.equal(meta.lastGreenSha, "abc");
});

test("the notification text carries the cause and fix outcome, escaped and bounded", () => {
  const p = buildAnalysisPayload({
    analysis: "\n*Cause:* the <!channel> `strct` typo @here\n*Evidence:* ...",
    analyseResult: "success",
    fix: "opened",
    prUrl: "https://github.com/camunda/x/pull/9",
    runUrl: RUN,
    threaded: true,
  });
  assert.equal(p.text, "Release failure analysis: Cause: the &lt;!channel&gt; strct typo @\u2060here | draft fix PR opened: camunda/x/pull/9");
  const long = buildAnalysisPayload({ analysis: "&".repeat(1000), analyseResult: "success", fix: "none", runUrl: RUN, repoName: "r", refName: "main", threaded: false });
  assert.ok(long.text.startsWith("Release failure analysis for r on main: &amp;"));
  assert.ok(long.text.replace(/&amp;/g, "&").length <= MAX_NOTIFICATION_LENGTH);
  assert.match(long.text, /&amp;…$/, "cut before escaping, so no entity is split");
  const empty = buildAnalysisPayload({ analysis: "", analyseResult: "failure", fix: "none", runUrl: RUN, threaded: true });
  assert.equal(empty.text, "Release failure analysis");
});
