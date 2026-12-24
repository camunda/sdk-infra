#!/usr/bin/env node
// Decision logic for .github/workflows/sdk-security-gate.yml.
//
// Two subcommands, both configured through environment variables:
//
//   code-scanning  Wait for code scanning to analyse the commit being
//                  published, then list the open alerts on the ref. Writes a
//                  result object to $OUTPUT. Never exits non-zero for an API
//                  failure; that is recorded in the result so `evaluate` can
//                  apply the mode (report vs enforce) to it.
//
//   evaluate       Combine the per-type results, apply the threshold, mode
//                  and override, write the run summary, and exit 1 when the
//                  release must be blocked.
//
// A result object has the shape
//   { status: "ok" | "missing" | "skipped" | "error", infra?, message?, alerts: [...] }
// where `missing` means the feature has no data for the ref (for example code
// scanning was never run on it) and `skipped` means the gate chose not to look.
// `infra: true` marks an error caused by infrastructure the repo does not
// control (Vault, the App token, the GitHub API, a CI outage). Those fail open:
// the type is reported as not checked and does not block, so an outage cannot
// stop every SDK from releasing. Any other error still blocks.
//
// Zero dependencies: only Node built-ins and the `gh` CLI.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const ALERT_TYPES = ["code-scanning", "dependabot", "secret-scanning"];
export const SEVERITIES = ["low", "medium", "high", "critical"];
export const MODES = ["enforce", "report"];
export const MISSING_POLICIES = ["fail", "warn", "pass"];
export const DEPENDABOT_SCOPES = ["runtime", "development"];
export const MAX_OVERRIDE_DAYS = 30;
// Stays under the gate job's fixed timeout-minutes; expressions cannot do
// arithmetic, so the timeout cannot be derived from the input.
export const MAX_WAIT_MINUTES = 45;

const TYPE_LABELS = {
  "code-scanning": "Code scanning",
  dependabot: "Dependabot",
  "secret-scanning": "Secret scanning",
};

export function normalizeRef(ref) {
  const trimmed = (ref ?? "").trim();
  if (!trimmed) return "";
  return trimmed.startsWith("refs/") ? trimmed : `refs/heads/${trimmed}`;
}

/** Parses a comma/space/newline separated list. Returns { types, unknown }. */
/** Parses `dependabot-scopes`, the dependency scopes whose alerts can block. */
export function parseDependabotScopes(value) {
  const items = (value ?? "")
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return {
    scopes: DEPENDABOT_SCOPES.filter((s) => items.includes(s)),
    unknown: items.filter((s) => !DEPENDABOT_SCOPES.includes(s)),
  };
}

/**
 * Parses `dependabot-ignore-manifests`: exact manifest paths (no globs),
 * separated by commas, spaces or newlines. A leading `./` is dropped so
 * `./site/package-lock.json` matches the API's `site/package-lock.json`.
 */
export function parseIgnoredManifests(value) {
  const items = (value ?? "")
    .split(/[\s,]+/)
    .map((s) => s.trim().replace(/^(\.\/)+/, ""))
    .filter(Boolean);
  return [...new Set(items)];
}

/**
 * Whether a Dependabot alert comes from an ignored manifest. An alert with no
 * manifest path is never ignored, so it still blocks.
 */
export function isIgnoredManifest(alert, ignored) {
  return typeof alert.manifest === "string" && alert.manifest !== "" && ignored.includes(alert.manifest);
}

/**
 * A Dependabot alert's scope as the gate counts it. Anything but an explicit
 * `development` counts as runtime, so a missing or new scope value still
 * blocks.
 */
export function alertScope(alert) {
  return alert.scope === "development" ? "development" : "runtime";
}

export function parseAlertTypes(value) {
  const items = (value ?? "")
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const types = ALERT_TYPES.filter((t) => items.includes(t));
  const unknown = items.filter((t) => !ALERT_TYPES.includes(t));
  return { types, unknown };
}

function parseIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  // Out-of-range parts such as month 13 give an Invalid Date, whose
  // toISOString() throws.
  if (Number.isNaN(date.getTime())) return null;
  // Rejects calendar-invalid dates such as 2026-02-30, which Date rolls over.
  return date.toISOString().slice(0, 10) === value ? date : null;
}

/**
 * Validates the override pair. `today` is a YYYY-MM-DD string (UTC).
 * Returns { active, configured, problem? }. An override is active only when
 * both a reason and an expiry are given and the expiry is today or later but
 * no more than MAX_OVERRIDE_DAYS ahead.
 */
export function checkOverride({ reason, expires, today }) {
  const r = (reason ?? "").trim();
  const e = (expires ?? "").trim();
  if (!r && !e) return { active: false, configured: false };

  const fail = (problem) => ({ active: false, configured: true, problem });
  if (!r) return fail("SECURITY_GATE_OVERRIDE_EXPIRES is set but SECURITY_GATE_OVERRIDE_REASON is empty; the override needs a reason.");
  if (!e) return fail("SECURITY_GATE_OVERRIDE_REASON is set but SECURITY_GATE_OVERRIDE_EXPIRES is empty; the override needs an expiry (YYYY-MM-DD).");

  const expiry = parseIsoDate(e);
  if (!expiry) return fail(`SECURITY_GATE_OVERRIDE_EXPIRES '${e}' is not a valid YYYY-MM-DD date.`);
  const now = parseIsoDate(today);
  const days = Math.round((expiry - now) / 86_400_000);
  if (days < 0) return fail(`The security gate override expired on ${e}. Remove SECURITY_GATE_OVERRIDE_REASON and SECURITY_GATE_OVERRIDE_EXPIRES, or extend the expiry.`);
  if (days > MAX_OVERRIDE_DAYS) return fail(`SECURITY_GATE_OVERRIDE_EXPIRES '${e}' is more than ${MAX_OVERRIDE_DAYS} days away; overrides are for short-lived hotfixes.`);

  return { active: true, configured: true, reason: r, expires: e };
}

const analysisKey = (a) => `${a.tool?.name ?? "unknown"}|${a.category ?? ""}`;
const createdAt = (a) => Date.parse(a.created_at);
// No analysis of a commit can predate the commit; this allows for committer
// clocks running ahead of GitHub's.
const CLOCK_SKEW_MS = 60 * 60_000;

/**
 * Decides whether code scanning has analysed `sha` with every tool/category
 * that analysed the baseline: the nearest of `ancestors` (SHAs of sha's
 * history, newest first) with any analysis. Ancestry, not timing, picks it, so a newer
 * commit whose scan happened to finish first cannot stand in for it. With no
 * analysed ancestor, every category seen is required (fails closed).
 * `analyses` comes from GET /code-scanning/analyses?ref=... (any order).
 * Analyses with an `error` never count as coverage. An error whose SARIF id is
 * in `processingFailed` (see isProcessingFailure) is GitHub's, not the scan's:
 * that category is settled, as nothing will analyse the commit again, and is
 * reported in `processingFailed` rather than `failed`.
 */
export function analysisCoverage(analyses, sha, ancestors, processingFailed = new Set()) {
  const mine = analyses.filter((a) => a.commit_sha === sha);
  const analysed = new Set(analyses.map((a) => a.commit_sha));
  const baselineSha = ancestors.find((c) => c !== sha && analysed.has(c));

  const present = new Set(mine.filter((a) => !a.error).map(analysisKey));
  const failures = new Map();
  const settled = new Map();
  for (const a of mine) {
    const k = analysisKey(a);
    if (!a.error || present.has(k)) continue;
    // A real failure of the scan outweighs GitHub failing to process another run.
    if (a.sarif_id && processingFailed.has(a.sarif_id)) {
      if (!failures.has(k)) settled.set(k, a.error);
    } else {
      failures.set(k, a.error);
      settled.delete(k);
    }
  }
  const expected = new Set(
    (baselineSha ? analyses.filter((a) => a.commit_sha === baselineSha) : analyses).map(analysisKey),
  );
  for (const k of [...present, ...failures.keys(), ...settled.keys()]) expected.add(k);
  const missing = [...expected].filter((k) => !present.has(k) && !settled.has(k));
  return {
    hasAny: analyses.length > 0,
    baselineSha,
    present: [...present],
    expected: [...expected],
    missing,
    failed: [...failures].map(([k, error]) => `${k}: ${error}`),
    processingFailed: [...settled.keys()],
    processingErrors: [...settled].map(([k, error]) => `${k}: ${error}`),
    complete: present.size + settled.size > 0 && missing.length === 0,
  };
}

/**
 * Whether an analysis's error is GitHub failing to process results it had
 * already accepted: GitHub reports the SARIF upload as processed with no
 * errors, yet stores the analysis with an error (typically "Unknown Error" and
 * no rules). A failed scan reports its own errors on the upload instead.
 * `sarif` is GET /code-scanning/sarifs/{sarif_id}.
 */
export function isProcessingFailure(analysis, sarif) {
  return Boolean(analysis?.error) && sarif?.processing_status === "complete" && !(sarif.errors?.length);
}

/**
 * Whether a newest-first window of analyses provably holds everything needed.
 * No analysis of a commit predates the commit, so a window reaching back past
 * `notBefore` holds every analysis of `sha`, and one reaching back past the
 * committer date of each ancestor up to the baseline holds all of the
 * baseline's analyses and proves the nearer ancestors have none. `ancestors`
 * is sha's history, newest first, as `{ sha, date }` (epoch ms).
 */
export function windowIsSufficient(analyses, sha, notBefore, ancestors) {
  if (!analyses.length) return false;
  const oldest = Math.min(...analyses.map(createdAt));
  if (!(oldest < notBefore)) return false;
  const analysed = new Set(analyses.map((a) => a.commit_sha));
  const baseline = ancestors.findIndex((c) => analysed.has(c.sha));
  if (baseline < 0) return false;
  const bound = Math.min(...ancestors.slice(0, baseline + 1).map((c) => c.date)) - CLOCK_SKEW_MS;
  // A missing date makes the bound NaN: keep paging, and fail closed at the cap.
  return oldest < bound;
}

/**
 * For each of `keys`, the newest successful analysis in `analyses`. Alerts
 * listed by ref reflect exactly these. Returns the first key whose newest
 * analysis is for another commit (`moved`), every such commit (`others`), and
 * the keys with no successful analysis in the window (`unresolved`).
 */
export function movedPast(analyses, sha, keys) {
  const newest = new Map();
  for (const a of analyses) {
    if (a.error) continue;
    const k = analysisKey(a);
    if (!newest.has(k) || createdAt(a) > createdAt(newest.get(k))) newest.set(k, a);
  }
  const unresolved = keys.filter((k) => !newest.has(k));
  const others = [...new Set(keys.map((k) => newest.get(k)?.commit_sha).filter((c) => c && c !== sha))];
  return { moved: others[0] ?? null, others, unresolved };
}

/** GitHub's mapping of a SARIF `security-severity` score to a level. */
export function severityFromScore(score) {
  const n = Number(score);
  if (score === undefined || score === null || score === "" || !Number.isFinite(n) || n <= 0) return null;
  if (n >= 9) return "critical";
  if (n >= 7) return "high";
  if (n >= 4) return "medium";
  return "low";
}

/**
 * The rule a SARIF result refers to. `rule.toolComponent` names the component
 * (an index into `tool.extensions`, or a name/guid); without one the driver is
 * meant. An index is read in that component only. A bare rule ID that the
 * referenced component does not define, or that several components define,
 * takes the highest `security-severity` among the matches, so an ambiguous
 * reference cannot lower a finding's severity.
 */
const isIndex = (i) => Number.isInteger(i) && i >= 0;

function resolveSarifRule(res, driver, extensions) {
  const ref = res.rule ?? {};
  const tc = ref.toolComponent;
  let comp = driver;
  if (tc) {
    // SARIF uses -1 for "no index": resolve such a reference by name/guid.
    if (isIndex(tc.index)) comp = extensions[tc.index];
    else comp = [driver, ...extensions].find((c) => c && ((tc.guid && c.guid === tc.guid) || (tc.name && c.name === tc.name)));
  }
  const index = isIndex(ref.index) ? ref.index : tc ? undefined : res.ruleIndex;
  const byIndex = isIndex(index) ? comp?.rules?.[index] : undefined;
  const id = res.ruleId ?? ref.id ?? byIndex?.id;
  if (byIndex && (!id || byIndex.id === id || !byIndex.id)) return { id, rule: byIndex };
  const score = (r) => Number(r?.properties?.["security-severity"]) || 0;
  const pick = (rs) => rs.filter((r) => r && id && r.id === id).sort((a, b) => score(b) - score(a))[0];
  const rule = pick(comp?.rules ?? []) ?? pick([driver, ...extensions].flatMap((c) => c?.rules ?? [])) ?? byIndex ?? {};
  return { id, rule };
}

/**
 * The findings of one analysis, read from its SARIF (GET
 * /code-scanning/analyses/{id} as application/sarif+json), shaped like the
 * alerts listed by ref. Suppressed results are dropped, unless every
 * suppression is rejected (SARIF: a rejected suppression leaves the result
 * active; one with no status is accepted).
 */
export function sarifAlerts(sarif, analysis = {}) {
  const alerts = [];
  for (const run of sarif?.runs ?? []) {
    const driver = run.tool?.driver;
    const extensions = run.tool?.extensions ?? [];
    for (const res of run.results ?? []) {
      if ((res.suppressions ?? []).some((x) => x?.status !== "rejected")) continue;
      const { id, rule } = resolveSarifRule(res, driver, extensions);
      const loc = res.locations?.[0]?.physicalLocation ?? {};
      // GitHub stamps each result it has matched to an alert with that alert's
      // number, which is what identifies a finding: rule and location do not.
      const number = res.properties?.["github/alertNumber"];
      const alert = {
        number: Number.isInteger(number) ? number : undefined,
        severity: severityFromScore(rule.properties?.["security-severity"]),
        rule: id,
        description: rule.shortDescription?.text,
        path: loc.artifactLocation?.uri,
        line: loc.region?.startLine,
        message: [...new Set((res.message?.text ?? "").split("\n").map((l) => l.trim()).filter(Boolean))].join(" "),
        commit: analysis.commit_sha,
        category: analysis.category,
      };
      for (const k of Object.keys(alert)) if (alert[k] === undefined || alert[k] === null || alert[k] === "") delete alert[k];
      if (!alert.severity) alert.severity = null;
      alerts.push(alert);
    }
  }
  return alerts;
}

const findingKey = (a) => `${a.rule ?? ""}|${a.path ?? ""}|${a.line ?? ""}`;

function severityRank(severity) {
  return SEVERITIES.indexOf((severity ?? "").toLowerCase());
}

/** Splits a type's alerts into those at/above the threshold and the rest. */
export function classifyAlerts(type, alerts, threshold) {
  // Secret scanning alerts have no severity: every open one is a leaked credential.
  if (type === "secret-scanning") return { blocking: alerts, below: [], unrated: [] };
  const min = severityRank(threshold);
  const blocking = [];
  const below = [];
  const unrated = [];
  for (const alert of alerts) {
    const rank = severityRank(alert.severity);
    // Code scanning quality rules carry no security severity; they never block.
    if (rank < 0) unrated.push(alert);
    else if (rank >= min) blocking.push(alert);
    else below.push(alert);
  }
  return { blocking, below, unrated };
}

const MAX_FINDING_LENGTH = 200;

function describeAlert(type, alert) {
  if (type === "code-scanning") {
    // Results collected before these fields existed keep the short form.
    if (!alert.description && !alert.line && !alert.message) return [alert.rule, alert.path].filter(Boolean).join(" in ");
    const rule = alert.description ? `${alert.rule} (${alert.description})` : alert.rule;
    const where = alert.path ? ` at ${alert.path}${alert.line ? `:${alert.line}` : ""}` : "";
    let text = `${rule}${where}.`;
    if (alert.message) {
      const finding = alert.message.length > MAX_FINDING_LENGTH ? `${alert.message.slice(0, MAX_FINDING_LENGTH - 1)}…` : alert.message;
      text += ` ${finding}`;
    }
    const seen = Date.parse(alert.firstSeen);
    if (Number.isFinite(seen)) text += ` First seen ${new Date(seen).toISOString().slice(0, 16).replace("T", " ")} UTC.`;
    return text;
  }
  if (type === "dependabot") {
    const pkg = [alert.ecosystem, alert.package].filter(Boolean).join(":");
    return [pkg, alert.ghsa, alert.manifest && `(${alert.manifest})`].filter(Boolean).join(" ");
  }
  return alert.secretType ?? "secret";
}

const cell = (s) => String(s ?? "").replaceAll("|", "\\|").replaceAll("\n", " ");

/**
 * Applies the gate's policy. `config` holds the workflow inputs; `results`
 * maps each alert type to a result object (or undefined when it never
 * arrived). Returns { blocked, outcome, errors, warnings, blocking, summary }.
 */
export function evaluate(config, results) {
  const errors = [];
  const warnings = [];
  const rows = [];
  const blocking = [];
  const unchecked = [];
  const notes = [];
  let superseded = false;

  const mode = (config.mode ?? "").trim().toLowerCase();
  if (!MODES.includes(mode)) errors.push(`Unknown mode '${config.mode}'; expected one of ${MODES.join(", ")}.`);
  const threshold = (config.threshold ?? "").trim().toLowerCase();
  if (!SEVERITIES.includes(threshold)) errors.push(`Unknown severity-threshold '${config.threshold}'; expected one of ${SEVERITIES.join(", ")}.`);
  const onMissing = (config.onMissingCodeScanning ?? "").trim().toLowerCase();
  if (!MISSING_POLICIES.includes(onMissing)) errors.push(`Unknown on-missing-code-scanning '${config.onMissingCodeScanning}'; expected one of ${MISSING_POLICIES.join(", ")}.`);

  // Development-scope alerts are build and release tooling, not shipped code
  // (for example the copy of tar bundled inside npm, which no override can
  // reach). By default only runtime alerts block.
  const depScopes = parseDependabotScopes(config.dependabotScopes ?? "runtime");
  if (depScopes.unknown.length) errors.push(`Unknown dependabot-scopes: ${depScopes.unknown.join(", ")}. Expected any of ${DEPENDABOT_SCOPES.join(", ")}.`);
  if (!depScopes.scopes.length && !depScopes.unknown.length) errors.push("dependabot-scopes selects no scopes, so no Dependabot alert could block.");

  // Manifests the repo does not publish (for example a docs site): their
  // alerts are listed and warned about but do not block. Exact paths only.
  const ignoredManifests = parseIgnoredManifests(config.dependabotIgnoreManifests);
  for (const m of config.missingManifests ?? []) {
    warnings.push(`dependabot-ignore-manifests: '${m}' matches no file in the repo at this commit. Remove the stale entry.`);
  }

  const { types, unknown } = parseAlertTypes(config.alertTypes);
  if (unknown.length) errors.push(`Unknown alert-types: ${unknown.join(", ")}. Expected any of ${ALERT_TYPES.join(", ")}.`);
  if (!types.length) errors.push("alert-types selects no alert types, so the gate would check nothing.");

  const override = checkOverride({ reason: config.overrideReason, expires: config.overrideExpires, today: config.today });
  if (override.problem) warnings.push(`Override ignored: ${override.problem}`);

  for (const type of types) {
    const label = TYPE_LABELS[type];
    const result = results[type];
    if (!result) {
      errors.push(`${label}: no result was collected, so its alerts could not be checked.`);
      rows.push([label, "error: no result"]);
      continue;
    }
    if (result.message && result.status === "ok") warnings.push(`${label}: ${result.message}`);
    if (result.status === "error" && result.infra) {
      unchecked.push(`${label}: ${result.message ?? "failed to read alerts"}`);
      rows.push([label, "not checked (infrastructure error)"]);
      continue;
    }
    if (result.status === "error") {
      errors.push(`${label}: ${result.message ?? "failed to read alerts"}`);
      rows.push([label, "error"]);
      continue;
    }
    if (result.status === "skipped") {
      warnings.push(`${label}: ${result.message ?? "skipped"}`);
      rows.push([label, "skipped"]);
      continue;
    }
    if (result.status === "superseded") {
      superseded = true;
      notes.push(`${label}: ${result.message ?? "superseded by a newer push"}`);
      rows.push([label, `superseded by ${(result.supersededBy ?? "a newer commit").slice(0, 12)} (not checked here)`]);
      continue;
    }
    if (result.status === "missing") {
      const msg = `${label}: ${result.message ?? "no data for this ref"}`;
      if (type === "code-scanning" && onMissing === "pass") rows.push([label, "not enabled (allowed)"]);
      else if (type === "code-scanning" && onMissing === "warn") {
        warnings.push(msg);
        rows.push([label, "not enabled (warning)"]);
      } else {
        errors.push(msg);
        rows.push([label, "not enabled"]);
      }
      continue;
    }
    let alerts = result.alerts ?? [];
    let excluded = [];
    let ignored = [];
    if (type === "dependabot") {
      ignored = alerts.filter((a) => isIgnoredManifest(a, ignoredManifests));
      alerts = alerts.filter((a) => !isIgnoredManifest(a, ignoredManifests));
      excluded = alerts.filter((a) => !depScopes.scopes.includes(alertScope(a)));
      alerts = alerts.filter((a) => depScopes.scopes.includes(alertScope(a)));
    }
    const split = classifyAlerts(type, alerts, threshold || "high");
    for (const alert of split.blocking) blocking.push({ type, ...alert });
    const parts = [`${split.blocking.length} blocking`];
    if (type !== "secret-scanning") parts.push(`${split.below.length} below threshold`);
    if (split.unrated.length) parts.push(`${split.unrated.length} without a security severity`);
    if (excluded.length) {
      const scopes = [...new Set(excluded.map(alertScope))].join(", ");
      parts.push(`${excluded.length} in ${scopes} scope (not blocking)`);
      const atThreshold = classifyAlerts(type, excluded, threshold || "high").blocking;
      if (atThreshold.length) {
        warnings.push(`Dependabot: ${atThreshold.length} alert(s) at or above ${threshold} only affect ${scopes} dependencies, so they do not block: ${atThreshold.map((a) => `#${a.number} ${describeAlert(type, a)}`).join("; ")}.`);
      }
    }
    if (ignored.length) {
      parts.push(`${ignored.length} in ignored manifests (not blocking)`);
      const atThreshold = classifyAlerts(type, ignored, threshold || "high").blocking;
      if (atThreshold.length) {
        warnings.push(`Dependabot: ${atThreshold.length} alert(s) at or above ${threshold} are in manifests listed in dependabot-ignore-manifests, so they do not block: ${atThreshold.map((a) => `#${a.number} ${describeAlert(type, a)}`).join("; ")}.`);
      }
    }
    rows.push([label, parts.join(", ")]);
  }

  const problems = blocking.length > 0 || errors.length > 0;
  let outcome;
  let blocked = false;
  if (!problems) outcome = superseded ? "superseded" : "passed";
  else if (override.active) outcome = "passed under override";
  else if (mode === "report") outcome = "passed in report mode";
  else {
    outcome = "blocked";
    blocked = true;
  }

  if (override.active && !problems) {
    warnings.push(`An override is set (expires ${override.expires}) but nothing needed it. Remove SECURITY_GATE_OVERRIDE_REASON and SECURITY_GATE_OVERRIDE_EXPIRES.`);
  }

  const lines = [];
  lines.push(`## Security gate: ${outcome}`);
  lines.push("");
  lines.push(`Ref \`${config.ref}\` at \`${(config.sha ?? "").slice(0, 12)}\`. Threshold: **${threshold}** and above. Mode: **${mode}**.`);
  lines.push("");
  if (override.active && problems) {
    lines.push(`> [!WARNING]`);
    lines.push(`> Released under override until ${override.expires}: ${cell(override.reason)}`);
    lines.push("");
  } else if (blocked) {
    lines.push(`> [!CAUTION]`);
    lines.push(`> This release is blocked. Fix or dismiss the alerts below, or set the \`SECURITY_GATE_OVERRIDE_REASON\` and \`SECURITY_GATE_OVERRIDE_EXPIRES\` repo variables for a hotfix.`);
    lines.push("");
  }
  if (superseded) {
    lines.push(`> [!NOTE]`);
    lines.push(`> A newer push to this branch supersedes this run: its release run gates and publishes the newer commit.`);
    lines.push("");
  }
  if (unchecked.length) {
    lines.push(`> [!WARNING]`);
    lines.push(`> Not every alert type could be checked because of an infrastructure error, so those alerts did not block. Check them by hand before relying on this release.`);
    lines.push("");
  }
  lines.push("| Check | Result |", "| --- | --- |");
  for (const [label, text] of rows) lines.push(`| ${label} | ${cell(text)} |`);
  lines.push("");
  if (blocking.length) {
    lines.push("### Blocking alerts", "", "| Type | Alert | Severity | Detail |", "| --- | --- | --- | --- |");
    for (const a of blocking) {
      const link = a.url ? `[#${a.number}](${a.url})` : `#${a.number}`;
      lines.push(`| ${TYPE_LABELS[a.type]} | ${link} | ${cell(a.severity ?? "n/a")} | ${cell(describeAlert(a.type, a))} |`);
    }
    lines.push("");
  }
  if (errors.length) {
    lines.push("### Errors", "", ...errors.map((e) => `- ${e}`), "");
  }
  if (unchecked.length) {
    lines.push("### Not checked (infrastructure error)", "", ...unchecked.map((u) => `- ${u}`), "");
  }
  if (notes.length) {
    lines.push("### Notes", "", ...notes.map((n) => `- ${n}`), "");
  }
  if (warnings.length) {
    lines.push("### Warnings", "", ...warnings.map((w) => `- ${w}`), "");
  }

  return { blocked, superseded, outcome, errors, warnings, notes, unchecked, blocking, summary: lines.join("\n") };
}

// --- gh API helpers -------------------------------------------------------

function gh(args) {
  const r = spawnSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status === 0) return { ok: true, data: JSON.parse(r.stdout || "null") };
  const status = Number(/HTTP (\d{3})/.exec(r.stderr ?? "")?.[1]) || null;
  let message = (r.stderr ?? "").trim() || r.error?.message || "gh api failed";
  try {
    message = JSON.parse(r.stdout).message || message;
  } catch {
    // The body was not JSON; keep stderr.
  }
  return { ok: false, status, message };
}

/** Code scanning has nothing for this ref, as opposed to a real failure. */
function isMissing(res) {
  return (
    res.status === 404 ||
    (res.status === 403 && /not enabled|advanced security/i.test(res.message))
  );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const MAX_ANALYSIS_PAGES = 10;

const ANALYSES_ORDER = "sort=created&direction=desc&per_page=100";

/**
 * Pages newest-first through the ref's analyses until `enough(all)` holds or
 * the pages run out. `truncated` means the page cap was hit first.
 */
function fetchAnalyses(api, repo, query, enough) {
  const all = [];
  for (let page = 1; page <= MAX_ANALYSIS_PAGES; page++) {
    const res = api([`repos/${repo}/code-scanning/analyses?${query}&${ANALYSES_ORDER}&page=${page}`]);
    // Keep the pages already read, so a failure they show still counts.
    if (!res.ok) return { ...res, data: all };
    const items = res.data ?? [];
    all.push(...items);
    if (items.length < 100 || enough(all)) return { ok: true, data: all };
  }
  return { ok: true, data: all, truncated: true };
}

export async function collectCodeScanning({ repo, ref, sha, waitMinutes, pollSeconds, runEvent, runRef, api = gh, wait = sleep, now = Date.now }) {
  const tagHint = ref.startsWith("refs/tags/")
    ? " Code scanning does not analyse tags; set the gate's `ref` input to the branch the tag was cut from."
    : "";
  const fail = (message) => ({ status: "error", message, alerts: [] });
  const infra = (message) => ({ status: "error", infra: true, message, alerts: [] });
  const deadline = now() + waitMinutes * 60_000;
  const query = `ref=${encodeURIComponent(ref)}`;

  // The commit's history, newest first: its ancestors pick the baseline, and
  // its date bounds how far back to page (no analysis of it can be older).
  const history = api([`repos/${repo}/commits?sha=${sha}&per_page=100`]);
  if (!history.ok) return infra(`reading the history of ${sha} failed: ${history.message}`);
  const commits = history.data ?? [];
  if (commits[0]?.sha !== sha) return fail(`could not read commit ${sha}.`);
  const ancestors = commits.slice(1).map((c) => ({ sha: c.sha, date: Date.parse(c.commit?.committer?.date) }));
  const ancestorShas = ancestors.map((c) => c.sha);
  const committed = Date.parse(commits[0].commit?.committer?.date);
  const notBefore = Number.isFinite(committed) ? committed - CLOCK_SKEW_MS : -Infinity;

  // GitHub sometimes fails to process results it has accepted from a scan that
  // succeeded. Default setup runs cannot be re-run, so that commit can never be
  // analysed again: treat the category as settled and fall back to its latest
  // successful analysis, as on a timeout. Anything not proven to be such a
  // failure (including a failed lookup) still blocks.
  const processingFailed = new Set();
  const checkedSarifs = new Set();
  const cover = (analyses) => {
    for (const a of analyses ?? []) {
      if (a.commit_sha !== sha || !a.error || !a.sarif_id || checkedSarifs.has(a.sarif_id)) continue;
      checkedSarifs.add(a.sarif_id);
      const sarif = api([`repos/${repo}/code-scanning/sarifs/${a.sarif_id}`]);
      if (sarif.ok && isProcessingFailure(a, sarif.data)) processingFailed.add(a.sarif_id);
    }
    return analysisCoverage(analyses ?? [], sha, ancestorShas, processingFailed);
  };
  // A failed analysis of the commit blocks whenever it is seen, including on
  // pages read before an API error that otherwise fails open.
  const failedIn = (analyses) => cover(analyses).failed;
  const failedMessage = (failed) => `code scanning failed to analyse ${sha} (${failed.join("; ")}). Re-run the analysis, then re-run this release.`;

  let coverage;
  for (;;) {
    const res = fetchAnalyses(api, repo, query, (all) => windowIsSufficient(all, sha, notBefore, ancestors));
    if (!res.ok) {
      if (isMissing(res)) return { status: "missing", message: `no code scanning analyses for ${ref} (${res.message}).${tagHint}`, alerts: [] };
      const seen = failedIn(res.data);
      if (seen.length) return fail(failedMessage(seen));
      return infra(`listing analyses failed: ${res.message}`);
    }
    coverage = cover(res.data);
    if (!coverage.hasAny) return { status: "missing", message: `no code scanning analyses for ${ref}.${tagHint}`, alerts: [] };
    if (coverage.failed.length) return fail(failedMessage(coverage.failed));
    // Coverage computed from a window that hit the page cap is unproven.
    if (res.truncated) {
      return fail(`the latest ${MAX_ANALYSIS_PAGES * 100} code scanning analyses of ${ref} do not reach back far enough to prove which categories must analyse ${sha}, so its alerts cannot be checked.`);
    }
    if (coverage.complete) break;
    if (now() >= deadline) break;
    console.log(`Waiting for code scanning to analyse ${sha.slice(0, 12)}; outstanding: ${coverage.missing.join(", ")}`);
    await wait(pollSeconds * 1000);
  }

  let message;
  const withNote = (note) => (message ? `${message} ${note}` : note);
  if (coverage.processingFailed.length) {
    message = `GitHub failed to process the code scanning results of ${sha.slice(0, 12)} (${coverage.processingErrors.join("; ")}), although the scan itself succeeded and its upload was processed without errors. The analysis cannot be re-run, so for ${coverage.processingFailed.join(", ")} the gate falls back to the latest successful analysis:`;
  }
  if (!coverage.complete) {
    const outstanding = coverage.missing.join(", ");
    // A late analysis is usually a CI outage, so fall back to the ref's latest
    // analysis rather than block every release until Actions recovers.
    message = withNote(waitMinutes > 0
      ? `code scanning did not finish analysing ${sha.slice(0, 12)} within ${waitMinutes} minutes (outstanding: ${outstanding}); alerts reflect the latest completed analysis of ${ref}, so findings new in this commit are not checked.`
      : `waiting is disabled and ${sha.slice(0, 12)} has not been analysed by ${outstanding}; alerts reflect the latest analysis of ${ref}.`);
  }

  const res = api(["--paginate", "--slurp", `repos/${repo}/code-scanning/alerts?${query}&state=open&per_page=100`]);
  if (!res.ok) {
    if (isMissing(res)) return { status: "missing", message: `no code scanning alerts for ${ref} (${res.message}).${tagHint}`, alerts: [] };
    return infra(`listing alerts failed: ${res.message}`);
  }
  const alerts = (res.data ?? []).flat().map((a) => {
    const instance = a.most_recent_instance ?? {};
    // CodeQL repeats the finding once per flow path; one copy says it all.
    const message = [...new Set((instance.message?.text ?? "").split("\n").map((l) => l.trim()).filter(Boolean))].join(" ");
    const alert = {
      number: a.number,
      severity: a.rule?.security_severity_level ?? null,
      rule: a.rule?.id ?? a.rule?.name,
      url: a.html_url,
      description: a.rule?.description,
      path: instance.location?.path,
      line: instance.location?.start_line,
      message,
      firstSeen: a.created_at,
    };
    for (const k of Object.keys(alert)) if (alert[k] === undefined || alert[k] === "") delete alert[k];
    return alert;
  });
  const listed = alerts;

  // The categories whose alerts must describe this commit or an accepted
  // fallback: those that analysed it, and those GitHub failed to process.
  const checkedKeys = (...covs) => [...new Set(covs.flatMap((c) => [...c.present, ...c.processingFailed]))];

  // Re-read the analyses after listing alerts, over a window that provably
  // holds every analysis of the commit (as the wait does), so that:
  // - an analysis of the commit that failed late (for example the category
  //   that timed out) still blocks, even if no category completed;
  // - alerts listed by ref, which describe the newest analysis of each
  //   category, still describe the commit for every category that analysed it.
  //   A push that lands during collection is caught too.
  const after = fetchAnalyses(api, repo, query, (all) => {
    if (!windowIsSufficient(all, sha, notBefore, ancestors)) return false;
    // cover, not analysisCoverage: a processing failure first seen here must be
    // classified before deciding the window holds its fallback analysis.
    const seen = cover(all);
    const checked = movedPast(all, sha, checkedKeys(coverage, seen));
    if (checked.unresolved.length) return false;
    // A moved category sends resolveMoved over every expected category, so the
    // window must hold each one's latest successful analysis too.
    if (!checked.moved) return true;
    return !movedPast(all, sha, [...new Set([...coverage.expected, ...seen.expected])]).unresolved.length;
  });
  const movedText = (moved) => `${ref} has moved on to ${moved.slice(0, 12)}, so its open alerts describe that commit rather than ${sha.slice(0, 12)}.`;
  // Two pushes close together. If every category's newest analysis is of an
  // ancestor, its scan just finished after this commit's: the ref's alerts stay
  // on that ancestor until the next push, so waiting cannot help. Fall back to
  // them, as on a timeout. If the ref moved on to a descendant and this run is
  // a push to that ref, the newer push's release run gates and publishes it
  // (and semantic-release does not publish from a commit behind its branch),
  // so this run is superseded. Anything else still fails closed.
  // Resolved over every expected category, not just those that analysed the
  // commit: after a timeout, a category that never did could have moved
  // anywhere. Any unresolved category fails closed.
  const ownFindings = (data, keys) => {
    const newest = new Map();
    for (const a of data) {
      if (a.error) continue;
      const k = analysisKey(a);
      if (!newest.has(k) || createdAt(a) > createdAt(newest.get(k))) newest.set(k, a);
    }
    const read = [];
    const unread = [];
    const found = [];
    for (const k of keys) {
      if (newest.get(k)?.commit_sha === sha) continue;
      const mine = data
        .filter((a) => !a.error && a.commit_sha === sha && analysisKey(a) === k)
        .sort((x, y) => createdAt(y) - createdAt(x))[0];
      if (!mine) {
        unread.push(k);
        continue;
      }
      const res = api(["-H", "Accept: application/sarif+json", `repos/${repo}/code-scanning/analyses/${mine.id}`]);
      if (!res.ok) {
        unread.push(k);
        continue;
      }
      read.push(k);
      found.push(...sarifAlerts(res.data, mine));
    }
    let alerts = [];
    if (found.length) {
      // Findings already listed by ref, or dismissed there, are not new. A
      // finding is matched by its alert number only: a new finding can sit at
      // a dismissed alert's rule and location. One without a number is
      // dropped only when it repeats a listed alert, which blocks anyway.
      const dismissed = api(["--paginate", "--slurp", `repos/${repo}/code-scanning/alerts?${query}&state=dismissed&per_page=100`]);
      // Without the dismissed list, dismissed findings would block: fall back
      // as for an unreadable SARIF (the ref's alerts still block).
      if (!dismissed.ok) return { read: [], unread: [...unread, ...read], alerts: [] };
      const dismissedNumbers = new Set((dismissed.data ?? []).flat().map((a) => a.number).filter(Number.isInteger));
      // A listed alert covers a finding only at the same or higher severity:
      // the commit's own analysis may rate it higher than the ref's.
      const listedRank = new Map();
      for (const a of listed) {
        for (const k of [Number.isInteger(a.number) ? `#${a.number}` : null, `@${findingKey(a)}`]) {
          if (k) listedRank.set(k, Math.max(listedRank.get(k) ?? -1, severityRank(a.severity)));
        }
      }
      const best = new Map();
      for (const a of found) {
        if (a.number !== undefined && dismissedNumbers.has(a.number)) continue;
        const fk = a.number !== undefined ? `#${a.number}` : `@${findingKey(a)}`;
        if (listedRank.has(fk) && listedRank.get(fk) >= severityRank(a.severity)) continue;
        const prev = best.get(fk);
        if (!prev || severityRank(a.severity) > severityRank(prev.severity)) best.set(fk, a);
      }
      alerts = [...best.values()];
    }
    return { read, unread, alerts };
  };
  const resolveMoved = (data) => {
    const keys = [...new Set([...coverage.expected, ...analysisCoverage(data, sha, ancestorShas, processingFailed).expected])];
    const { others, unresolved } = movedPast(data, sha, keys);
    if (unresolved.length) return null;
    if (others.every((c) => ancestorShas.includes(c))) {
      // Out of order: an ancestor's scan finished after this commit's. Where
      // the commit has its own successful analysis of a category, read that
      // category's findings from it, so findings new in the commit still count.
      const own = ownFindings(data, keys);
      const older = others.map((c) => c.slice(0, 12)).join(", ");
      const unread = own.unread.length
        ? ` For ${own.unread.join(", ")}, ${sha.slice(0, 12)}'s own results could not be read, so its open alerts describe that commit; findings new in ${sha.slice(0, 12)} are not checked there.`
        : "";
      const text = own.read.length
        ? `the latest successful analyses of ${ref} are of ${older}, an ancestor of ${sha.slice(0, 12)} whose scan finished out of order; for ${own.read.join(", ")} the gate also read ${sha.slice(0, 12)}'s own analysis.${unread}`
        : `the latest successful analyses of ${ref} are of ${older}, an ancestor of ${sha.slice(0, 12)}, so its open alerts describe that commit; findings new in ${sha.slice(0, 12)} are not checked.`;
      return { fallback: text, extra: own.alerts };
    }
    if (runEvent !== "push" || runRef !== ref || !ref.startsWith("refs/heads/")) return null;
    const newer = others.filter((c) => !ancestorShas.includes(c));
    const descends = (c) => {
      const cmp = api([`repos/${repo}/compare/${sha}...${c}`]);
      return cmp.ok && cmp.data?.status === "ahead";
    };
    if (!newer.every(descends)) return null;
    // Retained analyses prove ancestry, not that the branch is still ahead (it
    // may have been reset). Only a branch head that descends from this commit
    // has a push of its own to gate and publish it.
    const head = api([`repos/${repo}/git/ref/${ref.slice("refs/".length)}`]);
    const headSha = head.ok ? head.data?.object?.sha : null;
    if (!headSha || headSha === sha || !descends(headSha)) return null;
    return {
      superseded: {
        status: "superseded",
        supersededBy: newer[0],
        message: `${ref} has moved on to ${newer[0].slice(0, 12)}, which descends from ${sha.slice(0, 12)}; the release run for that push gates and publishes it, so this run does not.`,
        alerts: [],
      },
    };
  };
  if (!after.ok) {
    // What the pages read before the error prove still counts.
    const seen = failedIn(after.data);
    if (seen.length) return fail(failedMessage(seen));
    const partial = cover(after.data);
    const { moved } = movedPast(after.data ?? [], sha, checkedKeys(coverage, partial));
    if (moved && waitMinutes > 0) {
      // A category the partial window did not reach is unresolved, so it fails closed.
      const resolved = resolveMoved(after.data ?? []);
      if (resolved?.superseded) return resolved.superseded;
      if (resolved?.fallback) {
        message = withNote(resolved.fallback);
        alerts.push(...resolved.extra);
      } else return fail(`${movedText(moved)} Re-run the release from the latest commit, or use the override.`);
    }
    // Keep the alerts already read: they still block. Only the freshness
    // check fails open.
    const note = `re-reading analyses to confirm the alerts describe ${sha.slice(0, 12)} failed (${after.message}), so freshness was not verified.`;
    return { status: "ok", message: message ? `${message} Also, ${note}` : note, alerts };
  }
  if (after.truncated) {
    return fail(`the latest ${MAX_ANALYSIS_PAGES * 100} code scanning analyses of ${ref} do not reach back far enough to recheck ${sha}, so its alerts cannot be trusted.`);
  }
  const late = cover(after.data);
  if (late.failed.length) return fail(failedMessage(late.failed));
  if (late.processingFailed.length && !coverage.processingFailed.length) {
    message = withNote(`GitHub failed to process the code scanning results of ${sha.slice(0, 12)} (${late.processingErrors.join("; ")}), although the scan itself succeeded. The analysis cannot be re-run, so for ${late.processingFailed.join(", ")} the gate falls back to the latest successful analysis:`);
  }
  // Categories that analysed the commit only after the wait count too: if one
  // has since moved on, its alerts describe another commit. So do categories
  // GitHub failed to process: their alerts must come from an ancestor.
  const analysed = checkedKeys(coverage, late);
  if (analysed.length) {
    const { moved, unresolved } = movedPast(after.data, sha, analysed);
    if (unresolved.length) {
      return fail(`could not establish the latest analysis of ${ref} for ${unresolved.join(", ")}, so its alerts may describe another commit.`);
    }
    if (moved) {
      const text = movedText(moved);
      if (waitMinutes > 0) {
        const resolved = resolveMoved(after.data);
        if (resolved?.superseded) return resolved.superseded;
        if (!resolved?.fallback) return fail(`${text} Re-run the release from the latest commit, or use the override.`);
        message = withNote(resolved.fallback);
        alerts.push(...resolved.extra);
      } else {
        message = withNote(text);
      }
    }
  }
  return { status: "ok", ...(message ? { message } : {}), alerts };
}

/**
 * The ignored manifests that do not exist at `sha`, so stale entries get a
 * warning. Only a 404 counts as missing; any other failure is not reported,
 * since this check only warns.
 */
export function findMissingManifests({ repo, sha, manifests, api = gh }) {
  if (!repo || !manifests.length) return [];
  return manifests.filter((m) => {
    const path = m.split("/").map(encodeURIComponent).join("/");
    const res = api([`repos/${repo}/contents/${path}${sha ? `?ref=${encodeURIComponent(sha)}` : ""}`, "--silent"]);
    return !res.ok && res.status === 404;
  });
}

// --- CLI ------------------------------------------------------------------

function readResult(label, { file, json }) {
  try {
    if (file) return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
    return json ? JSON.parse(json) : undefined;
  } catch (err) {
    return { status: "error", message: `could not parse the ${label} result: ${err.message}`, alerts: [] };
  }
}

async function main(command) {
  const env = process.env;
  if (command === "code-scanning") {
    const requested = Number(env.WAIT_MINUTES ?? 0);
    if (!Number.isFinite(requested) || requested < 0) {
      writeFileSync(env.OUTPUT, JSON.stringify({ status: "error", message: `code-scanning-wait-minutes '${env.WAIT_MINUTES}' is not a non-negative number.`, alerts: [] }));
      return 0;
    }
    if (requested > MAX_WAIT_MINUTES) console.log(`::warning::code-scanning-wait-minutes ${requested} is capped at ${MAX_WAIT_MINUTES}.`);
    const result = await collectCodeScanning({
      repo: env.REPO,
      ref: normalizeRef(env.REF),
      sha: env.SHA,
      waitMinutes: Math.min(requested, MAX_WAIT_MINUTES),
      pollSeconds: Number(env.POLL_SECONDS ?? 30),
      // The caller's event and ref: a reusable workflow sees the caller's context.
      runEvent: env.GITHUB_EVENT_NAME,
      runRef: env.GITHUB_REF,
    });
    writeFileSync(env.OUTPUT, JSON.stringify(result));
    console.log(`Code scanning: ${result.status}${result.message ? ` - ${result.message}` : ""} (${result.alerts.length} open alerts)`);
    return 0;
  }

  if (command === "evaluate") {
    const results = {
      "code-scanning": readResult("code scanning", { file: env.CODE_SCANNING_FILE }),
      dependabot: readResult("Dependabot", { json: env.DEPENDABOT_RESULT }),
      "secret-scanning": readResult("secret scanning", { json: env.SECRET_SCANNING_RESULT }),
    };
    // The collect job failed outright (for example the runner died) rather
    // than recording an error, so its types have no trustworthy result.
    // `collect` has job-level continue-on-error, so its result can read as
    // success after a failure; COLLECT_COMPLETED is set only by its last step.
    const collectFailed = env.COLLECT_RESULT && env.COLLECT_RESULT !== "skipped"
      && (env.COLLECT_RESULT !== "success" || env.COLLECT_COMPLETED !== "true");
    if (collectFailed) {
      for (const type of ["dependabot", "secret-scanning"]) {
        results[type] ??= { status: "error", infra: true, message: `the collect job did not complete (result '${env.COLLECT_RESULT}').`, alerts: [] };
      }
    }
    const verdict = evaluate(
      {
        mode: env.MODE,
        threshold: env.THRESHOLD,
        alertTypes: env.ALERT_TYPES,
        onMissingCodeScanning: env.ON_MISSING_CODE_SCANNING,
        dependabotScopes: env.DEPENDABOT_SCOPES,
        dependabotIgnoreManifests: env.DEPENDABOT_IGNORE_MANIFESTS,
        missingManifests: findMissingManifests({ repo: env.REPO, sha: env.SHA, manifests: parseIgnoredManifests(env.DEPENDABOT_IGNORE_MANIFESTS) }),
        overrideReason: env.OVERRIDE_REASON,
        overrideExpires: env.OVERRIDE_EXPIRES,
        ref: normalizeRef(env.REF),
        sha: env.SHA,
        today: new Date().toISOString().slice(0, 10),
      },
      results,
    );
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${verdict.summary}\n`);
    console.log(verdict.summary);
    const level = verdict.blocked ? "error" : "warning";
    for (const e of verdict.errors) console.log(`::${level}::${e}`);
    for (const a of verdict.blocking) console.log(`::${level}::${TYPE_LABELS[a.type]} alert #${a.number} (${a.severity ?? "secret"}): ${describeAlert(a.type, a)} ${a.url ?? ""}`);
    for (const u of verdict.unchecked) console.log(`::warning::Not checked (infrastructure error): ${u}`);
    for (const w of verdict.warnings) console.log(`::warning::${w}`);
    for (const n of verdict.notes) console.log(`::notice::${n}`);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `superseded=${verdict.superseded}\n`);
    console.log(`Security gate ${verdict.outcome}.`);
    return verdict.blocked ? 1 : 0;
  }

  console.error("usage: security-gate.mjs <code-scanning|evaluate>");
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv[2]).then(
    (code) => process.exit(code),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
