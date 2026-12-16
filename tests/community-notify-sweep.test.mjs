// Tests for .github/scripts/community-notify-sweep.mjs, the scheduled sweep
// behind .github/workflows/sdk-slack-community-notify.yml. A bug here either
// spams the SDK alerts channel on every sweep or silently drops community PRs.
//
// Uses node:test (zero dependencies). Run with: node --test tests/

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  classifyPr,
  communityPayload,
  findMarker,
  listMerged,
  listOpened,
  slackClient,
  sweep,
} from "../.github/scripts/community-notify-sweep.mjs";

const NOW = Date.parse("2026-12-03T00:00:00Z");
const CUTOFF = NOW - 48 * 3600_000;
const REPO = "camunda/orchestration-cluster-api-js";
const hoursAgo = (h) => new Date(NOW - h * 3600_000).toISOString();

const actionsBot = { login: "github-actions[bot]", type: "Bot" };
const marker = (body, user = actionsBot) => ({ user, body });

function pr(number, { login = "someone", type = "User", assoc = "NONE", created = 1, updated = created, merged = null } = {}) {
  return {
    number,
    title: `PR ${number}`,
    html_url: `https://github.com/${REPO}/pull/${number}`,
    user: { login, type },
    author_association: assoc,
    created_at: hoursAgo(created),
    updated_at: hoursAgo(updated),
    merged_at: merged === null ? null : hoursAgo(merged),
  };
}

/** A fake `gh api` over a fixed set of PRs and comments that records writes. */
function fakeApi({ prs = [], comments = {}, failComments = [], failMarker = false } = {}) {
  const writes = [];
  const calls = [];
  const api = (args) => {
    calls.push(args.join(" "));
    if (args[0] === "--method") {
      if (failMarker) return { ok: false, message: "Resource not accessible by integration" };
      const n = Number(/issues\/(\d+)\/comments/.exec(args[2])[1]);
      writes.push({ number: n, body: args[4].replace(/^body=/, "") });
      return { ok: true, data: {} };
    }
    const path = args.at(-1);
    const c = /issues\/(\d+)\/comments/.exec(path);
    if (c) {
      const n = Number(c[1]);
      if (failComments.includes(n)) return { ok: false, message: "boom" };
      return { ok: true, data: [comments[n] ?? []] };
    }
    const page = Number(/[?&]page=(\d+)/.exec(path)[1]);
    const sorted = path.includes("sort=created")
      ? [...prs].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
      : [...prs].filter((p) => p.merged_at || path.includes("state=all")).sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
    return { ok: true, data: sorted.slice((page - 1) * 100, page * 100) };
  };
  return { api, writes, calls };
}

function fakeSlack({ canReact = true, failPost = [] } = {}) {
  const posts = [];
  const reactions = [];
  let ts = 1000;
  return {
    posts,
    reactions,
    canReact,
    async post(payload) {
      if (failPost.some((n) => payload.blocks[0].text.text.includes(`/pull/${n}|`))) return { ok: false, message: "channel_not_found" };
      posts.push(payload);
      return canReact ? { ok: true, channel: "C123", ts: `${ts++}.000100` } : { ok: true };
    },
    async react(ref) {
      reactions.push(ref);
      return { ok: true };
    },
  };
}

const run = (opts) =>
  sweep({ repo: REPO, repoName: "orchestration-cluster-api-js", cutoff: CUTOFF, isOrgMember: () => false, log: () => {}, ...opts });

describe("classifyPr", () => {
  it("announces fork contributors, dependency bots, and nobody else", () => {
    assert.equal(classifyPr(pr(1, { assoc: "NONE" })).category, "community");
    assert.equal(classifyPr(pr(1, { assoc: "CONTRIBUTOR" })).category, "community");
    assert.equal(classifyPr(pr(1, { assoc: "FIRST_TIME_CONTRIBUTOR" })).category, "community");
    for (const assoc of ["OWNER", "MEMBER", "COLLABORATOR"]) assert.equal(classifyPr(pr(1, { assoc })).category, "skip");
    assert.deepEqual(classifyPr(pr(1, { login: "renovate[bot]", type: "Bot" })), { category: "dependency-bot", botName: "Renovate" });
    assert.deepEqual(classifyPr(pr(1, { login: "dependabot[bot]", type: "Bot" })), { category: "dependency-bot", botName: "Dependabot" });
    assert.equal(classifyPr(pr(1, { login: "camunda-sdk-automation[bot]", type: "Bot", assoc: "NONE" })).category, "skip");
    assert.equal(classifyPr(pr(1, { login: "Copilot", type: "Bot", assoc: "NONE" })).category, "skip");
  });

  it("does not treat a login that names an Object.prototype property as a bot", () => {
    for (const login of ["constructor", "toString", "__proto__"]) {
      assert.equal(classifyPr(pr(1, { login, assoc: "MEMBER" })).category, "skip");
      assert.equal(classifyPr(pr(1, { login, assoc: "NONE" })).category, "community");
    }
  });
});

describe("findMarker", () => {
  it("trusts only github-actions[bot] and parses both marker forms", () => {
    assert.deepEqual(findMarker([marker('<!-- slack-msg channel="C0ABC" ts="1700000000.000100" -->')]), { channel: "C0ABC", ts: "1700000000.000100" });
    assert.deepEqual(findMarker([marker("<!-- slack-notified -->")]), {});
    assert.equal(findMarker([]), null);
    const forged = '<!-- slack-msg channel="C0EVIL" ts="1.2" -->';
    assert.equal(findMarker([marker(forged, { login: "mallory", type: "User" })]), null);
    assert.equal(findMarker([marker(forged, { login: "github-actions", type: "User" })]), null);
  });

  it("ignores a malformed reference rather than passing it to Slack", () => {
    assert.equal(findMarker([marker('<!-- slack-msg channel="c0abc;x" ts="now" -->')]), null);
  });
});

describe("communityPayload", () => {
  it("escapes the contributor-controlled title so it cannot inject mentions or links", () => {
    const p = communityPayload({ mentionGroup: "S1", repoName: "r", author: "a", title: "<!channel> & <http://x|y>", url: "https://u" });
    const text = p.blocks[0].text.text;
    assert.match(text, /^<!subteam\^S1> /);
    assert.ok(text.includes("&lt;!channel&gt; &amp; &lt;http://x|y&gt;"));
    assert.ok(!text.includes("<!channel>"));
  });
});

describe("listing", () => {
  it("stops at the window and keeps only PRs merged within it", () => {
    const { api } = fakeApi({
      prs: [pr(1, { created: 1 }), pr(2, { created: 47 }), pr(3, { created: 49 }), pr(4, { created: 100, updated: 2, merged: 2 }), pr(5, { created: 100, updated: 3, merged: 60 })],
    });
    assert.deepEqual(listOpened(api, REPO, CUTOFF).data.map((p) => p.number), [1, 2]);
    assert.deepEqual(listMerged(api, REPO, CUTOFF).data.map((p) => p.number), [4]);
  });

  it("pages past 100 PRs", () => {
    const prs = Array.from({ length: 150 }, (_, i) => pr(i + 1, { created: 0.1 + i * 0.01 }));
    const { api, calls } = fakeApi({ prs });
    assert.equal(listOpened(api, REPO, CUTOFF).data.length, 150);
    assert.ok(calls.some((c) => c.includes("page=2")));
  });
});

describe("sweep", () => {
  it("announces an unannounced community PR once and records the Slack reference", async () => {
    const gh = fakeApi({ prs: [pr(7)] });
    const slack = fakeSlack();
    const first = await run({ api: gh.api, slack });
    assert.deepEqual(first.notified, [7]);
    assert.equal(slack.posts.length, 1);
    assert.deepEqual(gh.writes, [{ number: 7, body: '<!-- slack-msg channel="C123" ts="1000.000100" -->' }]);

    // The next sweep sees the marker written by the first.
    const again = fakeApi({ prs: [pr(7)], comments: { 7: [marker(gh.writes[0].body)] } });
    const second = await run({ api: again.api, slack });
    assert.deepEqual(second.notified, []);
    assert.equal(slack.posts.length, 1);
  });

  it("is not fooled into silence by a forged marker", async () => {
    const gh = fakeApi({ prs: [pr(7)], comments: { 7: [marker("<!-- slack-notified -->", { login: "mallory", type: "User" })] } });
    const slack = fakeSlack();
    assert.deepEqual((await run({ api: gh.api, slack })).notified, [7]);
  });

  it("skips maintainers, other bots and org members GitHub reports as CONTRIBUTOR", async () => {
    const gh = fakeApi({
      prs: [pr(1, { assoc: "MEMBER" }), pr(2, { login: "camunda-sdk-automation[bot]", type: "Bot" }), pr(3, { login: "insider", assoc: "CONTRIBUTOR" })],
    });
    const slack = fakeSlack();
    const result = await run({ api: gh.api, slack, isOrgMember: (login) => login === "insider" });
    assert.deepEqual(result.notified, []);
    assert.equal(slack.posts.length, 0);
  });

  it("holds back a community PR when org membership cannot be checked, and retries later", async () => {
    // GITHUB_TOKEN reports private org members as CONTRIBUTOR; a Vault outage
    // once announced every member's PR as community.
    const gh = fakeApi({ prs: [pr(7, { login: "maybe-member", assoc: "CONTRIBUTOR" }), pr(9, { login: "dependabot[bot]", type: "Bot" })] });
    const slack = fakeSlack();
    const held = await run({ api: gh.api, slack, isOrgMember: () => null });
    assert.deepEqual(held.notified, [9]);
    assert.equal(gh.writes.filter((w) => w.number === 7).length, 0);
    assert.match(held.errors.join("\n"), /#7: could not check whether maybe-member is an org member/);

    const later = await run({ api: fakeApi({ prs: [pr(7, { login: "maybe-member", assoc: "CONTRIBUTOR" })] }).api, slack, isOrgMember: () => false });
    assert.deepEqual(later.notified, [7]);
  });

  it("announces dependency bot PRs without the mention", async () => {
    const gh = fakeApi({ prs: [pr(9, { login: "dependabot[bot]", type: "Bot" })] });
    const slack = fakeSlack();
    await run({ api: gh.api, slack, mentionGroup: "S1" });
    assert.match(slack.posts[0].text, /^:robot_face: Dependabot PR/);
  });

  it("marks a webhook announcement so it is not repeated, and never reacts without a bot token", async () => {
    const gh = fakeApi({ prs: [pr(7), pr(8, { created: 100, updated: 1, merged: 1 })], comments: { 8: [marker('<!-- slack-msg channel="C1" ts="1.1" -->')] } });
    const slack = fakeSlack({ canReact: false });
    const result = await run({ api: gh.api, slack });
    assert.deepEqual(gh.writes, [{ number: 7, body: "<!-- slack-notified -->" }]);
    assert.deepEqual(result.reacted, []);
    assert.equal(slack.reactions.length, 0);
  });

  it("reacts to a merged PR's message only through a trusted marker", async () => {
    const gh = fakeApi({
      prs: [pr(4, { created: 100, updated: 1, merged: 1 }), pr(5, { created: 100, updated: 1, merged: 1 }), pr(6, { created: 100, updated: 1, merged: 1 })],
      comments: {
        4: [marker('<!-- slack-msg channel="C1" ts="1.1" -->')],
        5: [marker('<!-- slack-msg channel="C2" ts="2.2" -->', { login: "mallory", type: "User" })],
      },
    });
    const slack = fakeSlack();
    const result = await run({ api: gh.api, slack });
    assert.deepEqual(result.reacted, [4]);
    assert.deepEqual(slack.reactions, [{ channel: "C1", ts: "1.1" }]);
  });

  it("changes nothing in a dry run", async () => {
    const gh = fakeApi({ prs: [pr(7), pr(8, { created: 100, updated: 1, merged: 1 })], comments: { 8: [marker('<!-- slack-msg channel="C1" ts="1.1" -->')] } });
    const slack = fakeSlack();
    const result = await run({ api: gh.api, slack, dryRun: true });
    assert.deepEqual(result, { notified: [7], reacted: [8], errors: [] });
    assert.equal(slack.posts.length + slack.reactions.length + gh.writes.length, 0);
  });

  it("keeps going past a failing PR and reports every failure", async () => {
    const gh = fakeApi({ prs: [pr(1), pr(2), pr(3)], failComments: [2] });
    const slack = fakeSlack({ failPost: [3] });
    const result = await run({ api: gh.api, slack });
    assert.deepEqual(result.notified, [1]);
    assert.equal(result.errors.length, 2);
    assert.match(result.errors.join("\n"), /#2: reading comments failed/);
    assert.match(result.errors.join("\n"), /#3: posting to Slack failed: channel_not_found/);
  });

  it("reports a marker it could not record, since the PR will be announced again", async () => {
    const gh = fakeApi({ prs: [pr(7)], failMarker: true });
    const result = await run({ api: gh.api, slack: fakeSlack() });
    assert.deepEqual(result.notified, [7]);
    assert.match(result.errors[0], /#7: announced, but recording the marker failed/);
  });
});

describe("slackClient", () => {
  it("treats already_reacted as success and surfaces missing scopes", async () => {
    const reply = (body) => async () => ({ ok: true, json: async () => body });
    const ok = slackClient({ botToken: "x", channelId: "C1", fetchImpl: reply({ ok: false, error: "already_reacted" }) });
    assert.deepEqual(await ok.react({ channel: "C1", ts: "1.1" }), { ok: true });
    const scope = slackClient({ botToken: "x", channelId: "C1", fetchImpl: reply({ ok: false, error: "missing_scope", needed: "chat:write" }) });
    assert.match((await scope.post({ text: "t" })).message, /missing_scope \| needed: chat:write/);
  });

  it("requires a channel with a bot token, and announces nothing with no Slack credentials", async () => {
    assert.equal((await slackClient({ botToken: "x" }).post({})).ok, false);
    assert.deepEqual(await slackClient({}).post({}), { ok: true, skipped: true });
  });
});
