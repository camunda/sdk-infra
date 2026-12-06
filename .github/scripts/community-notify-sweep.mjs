#!/usr/bin/env node
// Scheduled sweep behind .github/workflows/sdk-slack-community-notify.yml.
//
// GitHub's default Actions policy blocks `pull_request_target` in public
// repositories, and on `pull_request` a fork PR gets no secrets, so a PR event
// can no longer reach Slack for exactly the PRs this exists for: community
// PRs from forks. Instead, a scheduled run asks for what changed:
//
//   - PRs opened within the lookback window that carry no notification marker
//     are classified (community / dependency bot / skip, the same rules as the
//     event path), posted to Slack and marked.
//   - PRs merged within the window whose marker records a Slack message get a
//     :white_check_mark: reaction on it (`already_reacted` keeps it idempotent).
//
// The marker is a hidden comment written with GITHUB_TOKEN, so only comments
// by github-actions[bot] are trusted: anyone can post a comment that looks
// like one.
//
// Configured through environment variables (see main). Zero dependencies:
// Node built-ins, fetch and the `gh` CLI.

import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const DEPENDENCY_BOTS = { "dependabot[bot]": "Dependabot", "renovate[bot]": "Renovate" };
export const MAINTAINER_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"];
export const MARKER_AUTHOR = "github-actions[bot]";
export const MAX_PAGES = 10;

const SLACK_MSG_RE = /<!-- slack-msg channel="(?<channel>[A-Z0-9]+)" ts="(?<ts>[0-9]+\.[0-9]+)" -->/;
// Written when the notification went out through the incoming webhook, which
// returns no message reference to react to.
const NOTIFIED_MARKER = "<!-- slack-notified -->";

/**
 * Who opened the PR decides whether it is announced. `community` still needs
 * the org membership check: GitHub can report CONTRIBUTOR for an org member
 * whose access comes only from the base permission.
 */
export function classifyPr(pr) {
  const login = pr.user?.login ?? "";
  // Own properties only: a login such as `constructor` must not match Object.prototype.
  if (Object.hasOwn(DEPENDENCY_BOTS, login)) return { category: "dependency-bot", botName: DEPENDENCY_BOTS[login] };
  if (pr.user?.type === "Bot" || login.endsWith("[bot]")) return { category: "skip", reason: "bot" };
  if (MAINTAINER_ASSOCIATIONS.includes(pr.author_association)) return { category: "skip", reason: pr.author_association };
  return { category: "community" };
}

/**
 * The PR's notification marker, from trusted comments only:
 * `{ channel, ts }` when a Slack message can be reacted to, `{}` when the PR
 * was announced without one, or null when it was never announced.
 */
export function findMarker(comments) {
  for (const c of comments ?? []) {
    if (c.user?.type !== "Bot" || c.user?.login !== MARKER_AUTHOR) continue;
    const body = c.body ?? "";
    const m = SLACK_MSG_RE.exec(body);
    if (m) return { channel: m.groups.channel, ts: m.groups.ts };
    if (body.includes(NOTIFIED_MARKER)) return {};
  }
  return null;
}

export function markerBody(post) {
  return post?.ts ? `<!-- slack-msg channel="${post.channel}" ts="${post.ts}" -->` : NOTIFIED_MARKER;
}

/** Escapes Slack mrkdwn control characters in contributor-controlled text. */
export function escapeSlack(text) {
  return String(text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function communityPayload({ mentionGroup, repoName, author, title, url }) {
  const prefix = mentionGroup ? `<!subteam^${mentionGroup}> ` : "";
  return {
    text: `${prefix}:busts_in_silhouette: New community pr on \`${repoName}\``,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `${prefix}:busts_in_silhouette: *New community pr*\n\n*Repo:* \`${repoName}\`\n*Author:* \`${author}\`\n*Title:* <${url}|${escapeSlack(title)}>`,
        },
      },
    ],
  };
}

export function dependencyBotPayload({ botName, repoName, title, url }) {
  const bot = botName || "Dependency bot";
  return {
    text: `:robot_face: ${bot} PR on \`${repoName}\``,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `:robot_face: *${bot} PR*\n\n*Repo:* \`${repoName}\`\n*Title:* <${url}|${escapeSlack(title)}>`,
        },
      },
    ],
  };
}

const at = (iso) => (iso ? Date.parse(iso) : NaN);

/**
 * Pages through a newest-first PR listing until `older(pr)` holds for an item
 * (every later item is older still) or the pages run out.
 */
function listUntil(api, path, older) {
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = api([`${path}&per_page=100&page=${page}`]);
    if (!res.ok) return res;
    const items = res.data ?? [];
    for (const pr of items) {
      if (older(pr)) return { ok: true, data: all };
      all.push(pr);
    }
    if (items.length < 100) return { ok: true, data: all };
  }
  return { ok: true, data: all, truncated: true };
}

export function listOpened(api, repo, cutoff) {
  return listUntil(api, `repos/${repo}/pulls?state=all&sort=created&direction=desc`, (pr) => at(pr.created_at) < cutoff);
}

/** A PR merged within the window was updated within it too, so stop on updated_at. */
export function listMerged(api, repo, cutoff) {
  const res = listUntil(api, `repos/${repo}/pulls?state=closed&sort=updated&direction=desc`, (pr) => at(pr.updated_at) < cutoff);
  if (!res.ok) return res;
  return { ...res, data: res.data.filter((pr) => at(pr.merged_at) >= cutoff) };
}

function listComments(api, repo, number) {
  const res = api(["--paginate", "--slurp", `repos/${repo}/issues/${number}/comments?per_page=100`]);
  return res.ok ? { ok: true, data: (res.data ?? []).flat() } : res;
}

/**
 * One sweep. Never throws for a single PR: failures are collected so the
 * remaining PRs are still handled, and the caller fails the run at the end.
 */
export async function sweep({ repo, repoName, cutoff, api, isOrgMember, slack, mentionGroup = "", dryRun = false, log = console.log }) {
  const errors = [];
  const notified = [];
  const reacted = [];
  const act = dryRun ? "would " : "";

  const opened = listOpened(api, repo, cutoff);
  if (!opened.ok) errors.push(`listing recently opened PRs failed: ${opened.message}`);
  if (opened.truncated) errors.push(`more than ${MAX_PAGES * 100} PRs opened in the window; older ones were not checked.`);

  for (const pr of opened.ok ? opened.data : []) {
    const verdict = classifyPr(pr);
    if (verdict.category === "skip") continue;
    if (verdict.category === "community") {
      const member = isOrgMember(pr.user.login);
      if (member === true) {
        log(`#${pr.number}: ${pr.user.login} is an org member (author_association=${pr.author_association}); not announced.`);
        continue;
      }
      // Fail closed: the workflow token reports private org members as
      // CONTRIBUTOR, so without the membership check every member's PR would
      // look like community. The PR stays unmarked, so the next sweep retries.
      if (member !== false) {
        errors.push(`#${pr.number}: could not check whether ${pr.user.login} is an org member; not announced, the next sweep retries.`);
        continue;
      }
    }
    const comments = listComments(api, repo, pr.number);
    if (!comments.ok) {
      errors.push(`#${pr.number}: reading comments failed: ${comments.message}`);
      continue;
    }
    if (findMarker(comments.data)) continue;

    const payload =
      verdict.category === "community"
        ? communityPayload({ mentionGroup, repoName, author: pr.user.login, title: pr.title, url: pr.html_url })
        : dependencyBotPayload({ botName: verdict.botName, repoName, title: pr.title, url: pr.html_url });
    log(`#${pr.number}: ${act}announce (${verdict.category}) "${pr.title}" by ${pr.user.login}.`);
    if (dryRun) {
      notified.push(pr.number);
      continue;
    }
    const post = await slack.post(payload);
    if (!post.ok) {
      errors.push(`#${pr.number}: posting to Slack failed: ${post.message}`);
      continue;
    }
    if (post.skipped) continue;
    notified.push(pr.number);
    const marked = api(["--method", "POST", `repos/${repo}/issues/${pr.number}/comments`, "-f", `body=${markerBody(post)}`]);
    if (!marked.ok) {
      errors.push(`#${pr.number}: announced, but recording the marker failed (${marked.message}); the next sweep will announce it again.`);
    }
  }

  if (slack.canReact) {
    const merged = listMerged(api, repo, cutoff);
    if (!merged.ok) errors.push(`listing recently merged PRs failed: ${merged.message}`);
    if (merged.truncated) errors.push(`more than ${MAX_PAGES * 100} PRs updated in the window; older merges were not checked.`);
    for (const pr of merged.ok ? merged.data : []) {
      const comments = listComments(api, repo, pr.number);
      if (!comments.ok) {
        errors.push(`#${pr.number}: reading comments failed: ${comments.message}`);
        continue;
      }
      const marker = findMarker(comments.data);
      if (!marker?.ts) continue;
      log(`#${pr.number}: ${act}react to the Slack message for the merged PR.`);
      if (dryRun) {
        reacted.push(pr.number);
        continue;
      }
      const res = await slack.react(marker);
      if (res.ok) reacted.push(pr.number);
      else errors.push(`#${pr.number}: adding the reaction failed: ${res.message}`);
    }
  }

  return { notified, reacted, errors };
}

// --- I/O ------------------------------------------------------------------

function gh(args, token) {
  const env = token ? { ...process.env, GH_TOKEN: token } : process.env;
  const r = spawnSync("gh", ["api", ...args], { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
  if (r.status === 0) return { ok: true, data: r.stdout.trim() ? JSON.parse(r.stdout) : null };
  const status = Number(/HTTP (\d{3})/.exec(r.stderr ?? "")?.[1]) || null;
  let message = (r.stderr ?? "").trim() || r.error?.message || "gh api failed";
  try {
    message = JSON.parse(r.stdout).message || message;
  } catch {
    // The body was not JSON; keep stderr.
  }
  return { ok: false, status, message };
}

function slackError(body) {
  return (body?.error ?? "unknown") + (body?.needed ? ` | needed: ${body.needed}` : "") + (body?.provided ? ` | provided: ${body.provided}` : "");
}

export function slackClient({ botToken, webhookUrl, channelId, fetchImpl = fetch }) {
  const api = async (method, body) => {
    try {
      const res = await fetchImpl(`https://slack.com/api/${method}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${botToken}`, "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      return await res.json();
    } catch (err) {
      return { ok: false, error: err.message };
    }
  };
  return {
    canReact: Boolean(botToken),
    async post(payload) {
      if (botToken) {
        if (!channelId) return { ok: false, message: "slack-channel-id is required when slack-bot-token is set" };
        const body = await api("chat.postMessage", { ...payload, channel: channelId });
        return body.ok ? { ok: true, channel: body.channel, ts: body.ts } : { ok: false, message: `chat.postMessage: ${slackError(body)}` };
      }
      if (webhookUrl) {
        try {
          const res = await fetchImpl(webhookUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(10_000),
          });
          return res.ok ? { ok: true } : { ok: false, message: `webhook: HTTP ${res.status}` };
        } catch (err) {
          return { ok: false, message: `webhook: ${err.message}` };
        }
      }
      return { ok: true, skipped: true };
    },
    async react({ channel, ts }) {
      const body = await api("reactions.add", { channel, timestamp: ts, name: "white_check_mark" });
      return body.ok || body.error === "already_reacted" ? { ok: true } : { ok: false, message: `reactions.add: ${slackError(body)}` };
    },
  };
}

async function main() {
  const env = process.env;
  const hours = Number(env.LOOKBACK_HOURS ?? 48);
  if (!Number.isFinite(hours) || hours <= 0) {
    console.log(`::error::lookback-hours '${env.LOOKBACK_HOURS}' is not a positive number.`);
    return 1;
  }
  const dryRun = env.DRY_RUN === "true";
  const [owner] = env.REPO.split("/");
  if (!env.SLACK_BOT_TOKEN && !env.SLACK_WEBHOOK_URL) {
    console.log("::warning::Neither slack-bot-token nor slack-webhook-url is set; nothing can be announced.");
  }
  if (!env.APP_TOKEN) {
    console.log("::warning::No camunda-sdk-automation App token (Vault or token minting failed), so org membership cannot be checked: community PRs are held back until a sweep can check it.");
  }
  const memberCache = new Map();
  const isOrgMember = (login) => {
    if (!env.APP_TOKEN) return null;
    if (!memberCache.has(login)) {
      // 204: member; 404: not. Anything else is unknown, and the sweep holds
      // the PR back rather than announcing a possible member as community.
      const res = gh([`orgs/${owner}/members/${login}`], env.APP_TOKEN);
      memberCache.set(login, res.ok ? true : res.status === 404 ? false : null);
    }
    return memberCache.get(login);
  };

  const result = await sweep({
    repo: env.REPO,
    repoName: env.REPO_NAME || env.REPO.split("/")[1],
    cutoff: Date.now() - hours * 3600_000,
    api: (args) => gh(args),
    isOrgMember,
    slack: slackClient({ botToken: env.SLACK_BOT_TOKEN, webhookUrl: env.SLACK_WEBHOOK_URL, channelId: env.CHANNEL_ID }),
    mentionGroup: env.MENTION_GROUP ?? "",
    dryRun,
  });

  const verb = dryRun ? "Would announce" : "Announced";
  const summary = [
    `## Community notification sweep${dryRun ? " (dry run)" : ""}`,
    "",
    `Window: the last ${hours} hours.`,
    "",
    `- ${verb}: ${result.notified.length ? result.notified.map((n) => `#${n}`).join(", ") : "none"}`,
    `- ${dryRun ? "Would react to" : "Reacted to"} merged: ${result.reacted.length ? result.reacted.map((n) => `#${n}`).join(", ") : "none"}`,
    ...(result.errors.length ? ["", "### Errors", "", ...result.errors.map((e) => `- ${e}`)] : []),
    "",
  ].join("\n");
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
  console.log(summary);
  for (const e of result.errors) console.log(`::error::${e}`);
  return result.errors.length ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
