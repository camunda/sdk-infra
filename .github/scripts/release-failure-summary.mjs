#!/usr/bin/env node
// Builds the Slack message behind .github/workflows/sdk-slack-notify.yml.
//
// The message used to say only that a release failed, with a link to the run.
// This lists the run's failed jobs, the steps that failed and each job's error
// lines (for the security gate, the alerts that blocked the release), so the
// channel can see what broke without opening the run.
//
// Reading the run needs `actions: read` on the caller's notify job. Without it,
// or if anything here fails, the message falls back to the link-only form.
//
// Log text is untrusted: it is escaped for Slack, so it cannot mention a group
// or render as a link. The payload is written to a file and posted as-is.
//
// Zero dependencies: Node built-ins and the `gh` CLI.

import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const MAX_JOBS = 5;
export const MAX_ERRORS = 5;
export const MAX_ERROR_LENGTH = 600;
// Slack rejects a section block whose text is longer than 3000 characters.
const SECTION_LIMIT = 3000;

const EXIT_CODE_LINE = /^Process completed with exit code \d+\.$/;
const FAILED = new Set(["failure", "timed_out"]);
const MAX_HEADER_LENGTH = 600;

const truncate = (s, n) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

/** The distinct `##[error]` lines of a job log, without timestamps or colours. */
export function extractErrors(log, { max = MAX_ERRORS, maxLength = MAX_ERROR_LENGTH } = {}) {
  const seen = new Set();
  for (const raw of (log ?? "").split("\n")) {
    const line = raw.replace(/\u001b\[[0-9;]*m/g, "");
    const i = line.indexOf("##[error]");
    if (i < 0) continue;
    const msg = line.slice(i + "##[error]".length).trim();
    if (msg) seen.add(msg);
  }
  let errors = [...seen];
  // The runner's closing line says nothing the step's own errors don't, unless
  // it is all there is.
  if (errors.some((e) => !EXIT_CODE_LINE.test(e))) errors = errors.filter((e) => !EXIT_CODE_LINE.test(e));
  const shown = errors.slice(0, max).map((e) => truncate(e, maxLength));
  if (errors.length > max) shown.push(`…and ${errors.length - max} more`);
  return shown;
}

export function slackEscape(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    // A word joiner after "@" keeps a bare @here, @channel or @handle in log
    // text from becoming a mention, however Slack parses the message.
    .replace(/@(?=\w)/g, "@\u2060");
}

/**
 * Every failed job of the run, with its failed steps. Error lines are read for
 * the first `maxJobs` only, the ones the message shows.
 * `api(path)` returns `{ ok, text }` for a job log.
 */
export function collectFailures(jobs, api, repo, { maxJobs = MAX_JOBS } = {}) {
  return jobs
    .filter((j) => FAILED.has(j.conclusion))
    .map((j, i) => {
      const log = i < maxJobs ? api(`repos/${repo}/actions/jobs/${j.id}/logs`) : { ok: false };
      const failure = {
        job: j.name,
        steps: (j.steps ?? []).filter((s) => FAILED.has(s.conclusion)).map((s) => s.name),
        errors: log.ok ? extractErrors(log.text) : [],
      };
      if (j.conclusion === "timed_out") failure.timedOut = true;
      return failure;
    });
}

/** The Slack payload. `prefix` (the group mention) is trusted; failure text is escaped. */
export function buildPayload({ prefix = "", workflowName, repoName, refName, runUrl, failures }) {
  const headline = `${prefix}:x: *${workflowName} failed*`;
  const blocks = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `${headline}\n\n*Repo:* \`${repoName}\`\n*Branch:* \`${refName}\`\n*Run:* <${runUrl}|View workflow run>`,
      },
    },
  ];
  const shown = (failures ?? []).slice(0, MAX_JOBS);
  for (const f of shown) {
    const at = f.steps.length ? ` at ${f.steps.map((s) => `_${slackEscape(s)}_`).join(", ")}` : "";
    // Bounded like the error lines, so a long job name or many failed steps
    // cannot push the section past Slack's limit. Cut on the raw text, so an
    // escape sequence is never split.
    const header = `*${slackEscape(f.job)}* ${f.timedOut ? "timed out" : "failed"}${at}`;
    let text = header.length > MAX_HEADER_LENGTH ? `${slackEscape(truncate(`${f.job} ${f.timedOut ? "timed out" : "failed"} at ${f.steps.join(", ")}`, MAX_HEADER_LENGTH))}` : header;
    for (const e of f.errors) {
      const line = `\n• ${slackEscape(e)}`;
      if (text.length + line.length > SECTION_LIMIT - 20) {
        text += "\n• …";
        break;
      }
      text += line;
    }
    // `verbatim`: log text must not auto-link bare URLs; `parse` does not reach blocks.
    blocks.push({ type: "section", text: { type: "mrkdwn", text, verbatim: true } });
  }
  const hidden = (failures ?? []).length - shown.length;
  if (hidden > 0) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: `…and ${hidden} more failed job(s); see the run.` } });
  }
  // No name linking or full parsing: only the explicit mention in `prefix` pings.
  return { text: `${headline} for \`${repoName}\` on \`${refName}\``, blocks, link_names: false, parse: "none" };
}

function gh(path, extra = []) {
  const run = (args) => spawnSync("gh", ["api", ...extra, ...args, path], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  // Job logs carry ANSI colours, which recent gh refuses to print without this
  // flag; older gh does not know the flag, so retry without it.
  let res = run(["--allow-escape-sequences"]);
  if (res.status !== 0 && /unknown flag/.test(res.stderr || "")) res = run([]);
  return res.status === 0 ? { ok: true, text: res.stdout } : { ok: false, message: (res.stderr || "").trim() };
}

function main() {
  const env = process.env;
  const repo = env.GITHUB_REPOSITORY;
  const runUrl = `${env.GITHUB_SERVER_URL}/${repo}/actions/runs/${env.GITHUB_RUN_ID}`;
  let failures = null;
  try {
    const res = gh(`repos/${repo}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}/jobs?per_page=100`, ["--paginate", "--slurp"]);
    if (res.ok) {
      const jobs = JSON.parse(res.text).flatMap((page) => page.jobs ?? []);
      failures = collectFailures(jobs, gh, repo);
    } else {
      console.log(`::notice::Could not read the run's jobs (${res.message}); sending the link-only message. Grant the notify job actions: read for details.`);
    }
  } catch (err) {
    console.log(`::notice::Could not summarise the failure (${err.message}); sending the link-only message.`);
    failures = null;
  }
  const payload = buildPayload({
    prefix: env.MENTION_PREFIX,
    workflowName: env.WORKFLOW_NAME,
    repoName: env.REPO_NAME,
    refName: env.GITHUB_REF_NAME,
    runUrl,
    failures,
  });
  writeFileSync(env.OUTPUT, JSON.stringify(payload));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
