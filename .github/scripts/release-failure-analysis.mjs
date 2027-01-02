#!/usr/bin/env node
// Helpers for .github/workflows/sdk-release-failure-analysis.yml and the
// bot-token path of sdk-slack-notify.yml.
//
//   context <dir>   Write what the agent needs to diagnose the failed run: the
//                   failed jobs and steps, the tail of each failed job's log,
//                   and the last commit this workflow released successfully.
//   payload <file>  Build the Slack reply from the agent's analysis and the
//                   outcome of the fix attempt.
//   pr-body <file>  Write the fix PR's body, with the analysis fenced and, when
//                   the fix changes only test files, a notice at the top.
//   post <file>     Send a payload with chat.postMessage and print its `ts`.
//
// Log text and the agent's analysis are untrusted: logs can carry anything a
// build printed, and the agent read those logs. Both are escaped for Slack, so
// they cannot mention anyone or render as a link.
//
// Zero dependencies: Node built-ins, fetch and the `gh` CLI.

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { collectFailures, slackEscape, MAX_JOBS } from "./release-failure-summary.mjs";

export const LOG_TAIL_LINES = 200;
export const MAX_LOG_LINE_LENGTH = 500;
export const MAX_ANALYSIS_LENGTH = 6000;
// Slack rejects a section block whose text is longer than 3000 characters.
const SECTION_LIMIT = 2900;

const FAILED = new Set(["failure", "timed_out"]);

/** The last `lines` lines of a job log, without timestamps or colours. */
export function logTail(log, { lines = LOG_TAIL_LINES, maxLength = MAX_LOG_LINE_LENGTH } = {}) {
  const clean = (log ?? "")
    .split("\n")
    .map((l) => l.replace(/\r$/, "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, ""))
    // The runner prefixes every line with an ISO timestamp.
    .map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, ""))
    .map((l) => (l.length > maxLength ? `${l.slice(0, maxLength - 1)}…` : l));
  while (clean.length && clean[clean.length - 1] === "") clean.pop();
  return clean.slice(-lines).join("\n");
}

/** A plain-text summary of the failed jobs, for the prompt. */
export function describeFailures(failures) {
  if (!failures?.length) return "No failed jobs were found in this run attempt.";
  return failures
    .map((f) => {
      const head = `- Job "${f.job}" ${f.timedOut ? "timed out" : "failed"}${f.steps.length ? ` at step(s): ${f.steps.map((s) => `"${s}"`).join(", ")}` : ""}`;
      return [head, ...f.errors.map((e) => `    error: ${e}`)].join("\n");
    })
    .join("\n");
}

/**
 * Split escaped text into section-sized chunks on line boundaries. A single
 * line longer than a section is cut, never dropped, and never inside an
 * `&amp;`-style entity.
 */
export function chunk(text, size = SECTION_LIMIT) {
  const out = [];
  let cur = "";
  for (const line of text.split("\n")) {
    let rest = line;
    while (rest.length > size) {
      if (cur) out.push(cur), (cur = "");
      let at = size;
      const partial = /&[a-z]{0,3}$/.exec(rest.slice(0, at));
      if (partial) at -= partial[0].length;
      out.push(rest.slice(0, at));
      rest = rest.slice(at);
    }
    const next = cur ? `${cur}\n${rest}` : rest;
    if (next.length > size) out.push(cur), (cur = rest);
    else cur = next;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/** Escape for Slack without splitting an entity when the text is cut short. */
function escapeBounded(text, max) {
  const raw = String(text ?? "").trim();
  const cut = raw.length > max ? `${raw.slice(0, max - 1)}…` : raw;
  return slackEscape(cut);
}

/**
 * The Slack reply. `analysis` is untrusted and escaped; everything else is
 * produced by the workflow.
 *
 * fix: "opened" | "existing" | "failed-checks" | "none" | "disabled" | "error"
 */
export function buildAnalysisPayload({ analysis, analyseResult, fix, prUrl, existingPrUrl, fixReason, runUrl, repoName, refName, threaded }) {
  const blocks = [];
  // `verbatim` stops Slack auto-linking bare URLs and names in the text; the
  // payload's `parse: "none"` does not reach into blocks.
  const section = (text) => ({ type: "section", text: { type: "mrkdwn", text, verbatim: true } });
  const context = threaded ? "" : ` for \`${repoName}\` on \`${refName}\` (<${runUrl}|run>)`;
  const headline = `:robot_face: *Release failure analysis*${context}`;
  blocks.push(section(headline));

  const body = analysis && analysis.trim() ? escapeBounded(analysis, MAX_ANALYSIS_LENGTH) : null;
  if (body) {
    for (const part of chunk(body)) blocks.push(section(part));
  } else {
    const why = analyseResult === "success" ? "The agent finished without writing an analysis." : "The analysis job did not complete.";
    blocks.push(section(`${why} See the <${runUrl}|workflow run>.`));
  }

  const fixLine = {
    opened: prUrl ? `:wrench: Opened a draft fix: <${prUrl}|${prUrl.replace(/^https:\/\/github\.com\//, "")}>. Its verify commands passed; review the diff before marking it ready.` : null,
    existing: existingPrUrl ? `:link: A fix PR from an earlier failure is still open: <${existingPrUrl}|${existingPrUrl.replace(/^https:\/\/github\.com\//, "")}>. No new fix was attempted.` : null,
    "failed-checks": `:warning: The agent drafted a fix but did not open a PR: ${slackEscape(fixReason || "its checks failed")}.`,
    error: ":warning: The agent drafted a fix, but pushing it or opening the PR failed. See the analysis run.",
  }[fix];
  if (fixLine) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: fixLine, verbatim: true }] });

  const text = notificationText({ analysis, fix, prUrl, existingPrUrl, fixReason, repoName, refName, threaded });
  return { text, blocks, link_names: false, parse: "none", unfurl_links: false, unfurl_media: false };
}

/**
 * Paths that are certainly test code, per language that can get a fix PR. Each
 * matches the SDK repo's layout; a path that could be product code, build
 * configuration or a generated model (e.g. `src/testing.ts`, `vitest.config.ts`,
 * Python's `test_*.py` outside tests/) is left out on purpose.
 */
const TEST_PATHS = {
  js: [/^tests?\//, /^tests?-(integration|support)\//, /(^|\/)__tests__\//, /\.(test|spec)\.[cm]?[jt]sx?$/],
  python: [/^tests?\//, /(^|\/)conftest\.py$/],
  csharp: [/^tests?\//],
  // The go tool never builds _test.go files or testdata/ into a package.
  go: [/_test\.go$/, /(^|\/)testdata\//, /^test\//],
  // Inline `#[cfg(test)]` modules share a file with product code, so only
  // modules in a file of their own count.
  rust: [/^tests\//, /(^|\/)src\/(.+\/)?([^/]+_)?tests\.rs$/],
  java: [/^([^/]+\/)*src\/test\//],
};

/**
 * Whether every changed path is a test file. False when there are no paths, the
 * language is unknown, or any path is not certainly a test.
 */
export function isTestOnlyChange(language, paths) {
  const patterns = Object.hasOwn(TEST_PATHS, language ?? "") ? TEST_PATHS[language] : null;
  return Boolean(patterns && paths?.length) && paths.every((p) => patterns.some((re) => re.test(p)));
}

const TEST_ONLY_NOTICE = [
  "> [!WARNING]",
  "> **This fix changes only test files.** Before you merge it, confirm that the product code is correct: the failing test may have exposed a product defect that this change hides. Could a real server, network or user trigger the same behaviour, and would the product's response be acceptable?",
  "",
];

/**
 * The fix PR's body. `testOnly` comes from the changed paths, never from the
 * agent's own claim. The analysis goes in a fence longer than any backtick run
 * inside it, so its text cannot mention anyone or close an issue.
 */
export function buildPrBody({ analysis, runUrl, base, testOnly = false }) {
  const text = String(analysis ?? "").trim() || "(no analysis written)";
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((r) => r.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return [
    ...(testOnly ? TEST_ONLY_NOTICE : []),
    `Proposed by the release failure analysis after [this \`${base}\` release failed](${runUrl}).`,
    "",
    "This is a draft because an agent wrote it unattended, after reading the failed run's logs, which are untrusted. The repo's verify commands passed on it, but they only show it builds and the tests pass: review the diff itself, and the analysis below, before marking it ready.",
    "",
    "<details><summary>Analysis</summary>",
    "",
    `${fence}text`,
    text,
    fence,
    "",
    "</details>",
    "",
  ].join("\n");
}

export const MAX_NOTIFICATION_LENGTH = 300;

/**
 * The message's top-level `text`: what notifications and screen readers get
 * instead of the blocks. The analysis's first line (normally its cause) and the
 * fix outcome, without formatting, cut on the raw text and then escaped.
 */
export function notificationText({ analysis, fix, prUrl, existingPrUrl, fixReason, repoName, refName, threaded }) {
  const head = threaded ? "Release failure analysis" : `Release failure analysis for ${repoName} on ${refName}`;
  const short = (url) => String(url ?? "").replace(/^https:\/\/github\.com\//, "");
  const outcome = {
    opened: prUrl ? `draft fix PR opened: ${short(prUrl)}` : null,
    existing: existingPrUrl ? `earlier fix PR still open: ${short(existingPrUrl)}` : null,
    "failed-checks": `fix drafted but not opened: ${fixReason || "its checks failed"}`,
    error: "fix drafted but opening the PR failed",
  }[fix];
  const first = String(analysis ?? "")
    .split("\n")
    .map((l) => l.replace(/[*_`~]/g, "").replace(/\s+/g, " ").trim())
    .find(Boolean);
  let detail = [first, outcome].filter(Boolean).join(" | ");
  const room = MAX_NOTIFICATION_LENGTH - head.length - 2;
  if (detail.length > room) detail = `${detail.slice(0, room - 1)}…`;
  return detail ? `${head}: ${slackEscape(detail)}` : head;
}

export const POST_TIMEOUT_MS = 10_000;

/**
 * Post with chat.postMessage. Returns the message `ts`. Bounded, so a stalled
 * Slack leaves the notify job time for its webhook fallback.
 */
export async function postMessage({ token, channel, threadTs, payload, fetchImpl = fetch, timeoutMs = POST_TIMEOUT_MS }) {
  const body = { ...payload, channel };
  if (threadTs) body.thread_ts = threadTs;
  const res = await fetchImpl("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!data.ok) {
    const scope = data.needed ? ` (needed: ${data.needed}, provided: ${data.provided})` : "";
    throw new Error(`chat.postMessage failed: ${data.error}${scope}`);
  }
  return data.ts;
}

function gh(path, extra = []) {
  const run = (args) => spawnSync("gh", ["api", ...extra, ...args, path], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  let res = run(["--allow-escape-sequences"]);
  if (res.status !== 0 && /unknown flag/.test(res.stderr || "")) res = run([]);
  return res.status === 0 ? { ok: true, text: res.stdout } : { ok: false, message: (res.stderr || "").trim() };
}

/** Collect the failed run's context into `dir`. */
export function writeContext(dir, { env = process.env, api = gh } = {}) {
  const repo = env.GITHUB_REPOSITORY;
  const runId = env.TARGET_RUN_ID || env.GITHUB_RUN_ID;
  const attempt = env.TARGET_RUN_ATTEMPT || env.GITHUB_RUN_ATTEMPT;
  mkdirSync(join(dir, "logs"), { recursive: true });

  const jobsRes = api(`repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`, ["--paginate", "--slurp"]);
  if (!jobsRes.ok) throw new Error(`could not read the run's jobs: ${jobsRes.message}`);
  const jobs = JSON.parse(jobsRes.text).flatMap((p) => p.jobs ?? []);
  const failed = jobs.filter((j) => FAILED.has(j.conclusion));

  const logs = new Map();
  const cached = (path) => {
    if (!logs.has(path)) logs.set(path, api(path));
    return logs.get(path);
  };
  const failures = collectFailures(jobs, cached, repo);
  const files = [];
  for (const j of failed.slice(0, MAX_JOBS)) {
    const log = cached(`repos/${repo}/actions/jobs/${j.id}/logs`);
    if (!log.ok) continue;
    const name = `${String(files.length + 1).padStart(2, "0")}-${j.name.replace(/[^\w.-]+/g, "_").slice(0, 60)}.log`;
    writeFileSync(join(dir, "logs", name), `${logTail(log.text)}\n`);
    files.push({ job: j.name, file: `logs/${name}` });
  }

  // The commit this workflow last ran green on for this branch before the failed
  // run, so the agent can diff what changed since. Bounded by the failed run's
  // creation time: a newer green run (a queued analysis, or a re-run of an old
  // failure) would hide the regression. Best effort: the run may be the first.
  let lastGreen = null;
  const runRes = api(`repos/${repo}/actions/runs/${runId}`);
  if (runRes.ok) {
    const run = JSON.parse(runRes.text);
    const before = run.created_at ? `&created=${encodeURIComponent(`<${run.created_at}`)}` : "";
    const q = `repos/${repo}/actions/workflows/${run.workflow_id}/runs?branch=${encodeURIComponent(run.head_branch ?? "")}&status=success${before}&per_page=1`;
    const greenRes = api(q);
    if (greenRes.ok) lastGreen = JSON.parse(greenRes.text).workflow_runs?.[0]?.head_sha ?? null;
  }

  writeFileSync(join(dir, "summary.txt"), `${describeFailures(failures)}\n`);
  writeFileSync(
    join(dir, "meta.json"),
    `${JSON.stringify({ runUrl: `${env.GITHUB_SERVER_URL}/${repo}/actions/runs/${runId}`, sha: env.GITHUB_SHA, ref: env.GITHUB_REF_NAME, lastGreenSha: lastGreen, logs: files }, null, 2)}\n`,
  );
  return { failures, files, lastGreen };
}

const readAnalysis = (file) => (file && existsSync(file) ? readFileSync(file, "utf8") : "");

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  const env = process.env;
  if (cmd === "context") {
    const { failures, lastGreen } = writeContext(arg);
    console.log(`Collected ${failures.length} failed job(s); last green commit: ${lastGreen ?? "none found"}.`);
    if (env.GITHUB_OUTPUT) writeFileSync(env.GITHUB_OUTPUT, `last-green-sha=${lastGreen ?? ""}\n`, { flag: "a" });
  } else if (cmd === "pr-body") {
    // NUL-separated, from `git diff -z`, so no path arrives quoted.
    const paths = readFileSync(env.CHANGED_PATHS_FILE, "utf8").split("\0").filter(Boolean);
    const testOnly = isTestOnlyChange(env.LANGUAGE, paths);
    writeFileSync(arg, buildPrBody({ analysis: readAnalysis(env.ANALYSIS_FILE), runUrl: env.RUN_URL, base: env.GITHUB_REF_NAME, testOnly }));
  } else if (cmd === "payload") {
    const analysis = readAnalysis(env.ANALYSIS_FILE);
    // Two forms: the thread reply, and a standalone message for the webhook,
    // which cannot thread and so must say which repo and branch it is about.
    const build = (threaded) => buildAnalysisPayload({
      analysis,
      analyseResult: env.ANALYSE_RESULT,
      fix: env.FIX_STATUS,
      prUrl: env.PR_URL,
      existingPrUrl: env.EXISTING_PR_URL,
      fixReason: env.FIX_REASON,
      runUrl: env.RUN_URL,
      repoName: env.REPO_NAME,
      refName: env.GITHUB_REF_NAME,
      threaded,
    });
    writeFileSync(arg, JSON.stringify(build(Boolean(env.SLACK_THREAD_TS))));
    writeFileSync(arg.replace(/\.json$/, "") + ".standalone.json", JSON.stringify(build(false)));
  } else if (cmd === "post") {
    const payload = JSON.parse(readFileSync(arg, "utf8"));
    const ts = await postMessage({ token: env.SLACK_BOT_TOKEN, channel: env.SLACK_CHANNEL_ID, threadTs: env.SLACK_THREAD_TS, payload });
    console.log(`Posted message ${ts}.`);
    if (env.GITHUB_OUTPUT) writeFileSync(env.GITHUB_OUTPUT, `ts=${ts}\n`, { flag: "a" });
  } else {
    console.error("usage: release-failure-analysis.mjs context <dir> | payload <file> | pr-body <file> | post <file>");
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.log(`::error::${err.message}`);
    process.exit(1);
  });
}
