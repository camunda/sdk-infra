// Tests for .github/scripts/release-failure-summary.mjs, which builds the Slack
// message sdk-slack-notify.yml posts when a release fails.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildPayload,
  collectFailures,
  extractErrors,
  slackEscape,
} from "../.github/scripts/release-failure-summary.mjs";

const GATE_LOG = [
  "2026-12-12T20:10:01.0000000Z ##[group]Run node .sdk-infra/.github/scripts/security-gate.mjs evaluate",
  "2026-12-12T20:10:02.0000000Z ## Security gate: blocked",
  "2026-12-12T20:10:02.1000000Z ##[error]Code scanning alert #29 (high): js/polynomial-redos in src/runtime/unifiedConfiguration.ts https://github.com/camunda/x/security/code-scanning/29",
  "2026-12-12T20:10:02.2000000Z \u001b[31m##[error]Code scanning alert #28 (high): js/polynomial-redos in src/runtime/unifiedConfiguration.ts https://github.com/camunda/x/security/code-scanning/28\u001b[0m",
  "2026-12-12T20:10:02.3000000Z ##[warning]Dependabot: 2 alert(s) only affect development dependencies",
  "2026-12-12T20:10:02.4000000Z ##[error]Code scanning alert #29 (high): js/polynomial-redos in src/runtime/unifiedConfiguration.ts https://github.com/camunda/x/security/code-scanning/29",
  "2026-12-12T20:10:03.0000000Z ##[error]Process completed with exit code 1.",
].join("\n");

describe("extractErrors", () => {
  it("returns each distinct error line without timestamps, colours or the exit-code line", () => {
    assert.deepEqual(extractErrors(GATE_LOG), [
      "Code scanning alert #29 (high): js/polynomial-redos in src/runtime/unifiedConfiguration.ts https://github.com/camunda/x/security/code-scanning/29",
      "Code scanning alert #28 (high): js/polynomial-redos in src/runtime/unifiedConfiguration.ts https://github.com/camunda/x/security/code-scanning/28",
    ]);
  });

  it("caps the number and length of lines", () => {
    const log = Array.from({ length: 9 }, (_, i) => `##[error]${i} ${"x".repeat(500)}`).join("\n");
    const errors = extractErrors(log, { max: 3, maxLength: 50 });
    assert.equal(errors.length, 4);
    assert.ok(errors.slice(0, 3).every((e) => e.length <= 50 && e.endsWith("…")));
    assert.equal(errors[3], "…and 6 more");
  });

  it("keeps the exit-code line when it is the only error", () => {
    assert.deepEqual(extractErrors("##[error]Process completed with exit code 2."), ["Process completed with exit code 2."]);
  });
});

describe("slackEscape", () => {
  it("escapes the characters Slack treats as markup, so a log cannot mention or link", () => {
    assert.equal(slackEscape("a <!channel> & <https://x|y>"), "a &lt;!channel&gt; &amp; &lt;https://x|y&gt;");
  });
});

describe("bare mentions", () => {
  it("cannot ping from log text: @here, @channel, @everyone or a handle", () => {
    const out = slackEscape("deploy @here and @channel, cc @everyone @emily.oram");
    assert.doesNotMatch(out, /@(here|channel|everyone|emily)/);
    assert.match(out, /@\u2060here/);
  });

  it("asks Slack not to link names in the payload", () => {
    const p = buildPayload({ workflowName: "Release", repoName: "r", refName: "main", runUrl: "u", failures: [] });
    assert.equal(p.link_names, false);
    assert.equal(p.parse, "none");
  });
});

describe("collectFailures", () => {
  const jobs = [
    { id: 1, name: "Security gate / collect", conclusion: "success", steps: [] },
    { id: 2, name: "Security gate / gate", conclusion: "failure", steps: [
      { name: "Wait for code scanning", conclusion: "success" },
      { name: "Evaluate", conclusion: "failure" },
    ] },
    { id: 3, name: "notify-release-failure / notify", conclusion: null, status: "in_progress", steps: [] },
    { id: 4, name: "Version & Publish (main)", conclusion: "skipped", steps: [] },
  ];

  it("lists failed jobs with their failed steps and error lines", () => {
    const api = (path) => (path.endsWith("/jobs/2/logs") ? { ok: true, text: GATE_LOG } : { ok: false });
    assert.deepEqual(collectFailures(jobs, api, "camunda/x"), [
      { job: "Security gate / gate", steps: ["Evaluate"], errors: extractErrors(GATE_LOG) },
    ]);
  });

  it("includes timed-out jobs and steps", () => {
    const timedOut = [{ id: 5, name: "Version & Publish", conclusion: "timed_out", steps: [{ name: "Publish", conclusion: "timed_out" }] }];
    const failures = collectFailures(timedOut, () => ({ ok: true, text: "" }), "camunda/x");
    assert.deepEqual(failures, [{ job: "Version & Publish", steps: ["Publish"], errors: [], timedOut: true }]);
    const p = buildPayload({ workflowName: "Release", repoName: "r", refName: "main", runUrl: "u", failures });
    assert.match(p.blocks[1].text.text, /\*Version &amp; Publish\* timed out at _Publish_/);
  });

  it("reads logs only for the jobs the message shows", () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ id: 10 + i, name: `job ${i}`, conclusion: "failure", steps: [] }));
    const calls = [];
    const failures = collectFailures(many, (p) => (calls.push(p), { ok: true, text: "##[error]boom" }), "camunda/x", { maxJobs: 3 });
    assert.equal(failures.length, 8);
    assert.equal(calls.length, 3);
    assert.deepEqual(failures[5].errors, []);
  });

  it("still lists the job and steps when its log cannot be read", () => {
    const failures = collectFailures(jobs, () => ({ ok: false }), "camunda/x");
    assert.deepEqual(failures, [{ job: "Security gate / gate", steps: ["Evaluate"], errors: [] }]);
  });
});

describe("buildPayload", () => {
  const base = {
    prefix: "<!subteam^S123> ",
    workflowName: "Release",
    repoName: "orchestration-cluster-api-js",
    refName: "main",
    runUrl: "https://github.com/camunda/x/actions/runs/1",
  };

  it("keeps today's message when there are no details", () => {
    const p = buildPayload({ ...base, failures: null });
    assert.equal(p.text, "<!subteam^S123> :x: *Release failed* for `orchestration-cluster-api-js` on `main`");
    assert.equal(p.blocks.length, 1);
    assert.match(p.blocks[0].text.text, /\*Run:\* <https:\/\/github\.com\/camunda\/x\/actions\/runs\/1\|View workflow run>/);
  });

  it("adds a section per failed job, escaped, and keeps the mention unescaped", () => {
    const p = buildPayload({ ...base, failures: [
      { job: "Security gate / gate", steps: ["Evaluate"], errors: ["Code scanning alert #29 (high): <script> & co"] },
    ] });
    assert.equal(p.blocks.length, 2);
    assert.match(p.blocks[0].text.text, /^<!subteam\^S123> :x:/);
    const details = p.blocks[1].text.text;
    assert.match(details, /\*Security gate \/ gate\* failed at _Evaluate_/);
    assert.match(details, /• Code scanning alert #29 \(high\): &lt;script&gt; &amp; co/);
    // Log text must not auto-link bare URLs; `parse: "none"` does not reach blocks.
    assert.equal(p.blocks[1].text.verbatim, true);
  });

  it("bounds the job and step header too", () => {
    const steps = Array.from({ length: 20 }, (_, i) => `step ${i} ${"z".repeat(180)}`);
    const p = buildPayload({ workflowName: "Release", repoName: "r", refName: "main", runUrl: "u", failures: [{ job: "j".repeat(400), steps, errors: ["boom"] }] });
    for (const b of p.blocks) assert.ok(b.text.text.length <= 3000, `${b.text.text.length}`);
    assert.match(p.blocks[1].text.text, /boom/);
  });

  it("stays within Slack's section limit", () => {
    const errors = Array.from({ length: 5 }, () => "y".repeat(300));
    const failures = Array.from({ length: 6 }, (_, i) => ({ job: `job ${i}`, steps: ["s"], errors }));
    const p = buildPayload({ ...base, failures });
    for (const b of p.blocks) assert.ok(b.text.text.length <= 3000, `${b.text.text.length}`);
    assert.match(p.blocks.at(-1).text.text, /more failed job/);
  });
});
