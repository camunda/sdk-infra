// Tests for actions/start-camunda/configure-registry-mirror.sh (camunda/sdk-infra#168).
//
// The script runs against stub `sudo`, `systemctl`, `docker` and `dockerd` commands on PATH
// and a temporary daemon.json, so what it would write and whether it would
// restart the daemon can be checked without touching the real Docker daemon.
//
// Uses node:test (zero dependencies). Run with: node --test tests/

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  statSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const script = path.resolve(
  __dirname,
  "../actions/start-camunda/configure-registry-mirror.sh",
);
const MIRROR = "https://mirror.gcr.io";

let dir;
let daemonJson;
let restartLog;

function stub(name, body) {
  const file = path.join(dir, "bin", name);
  writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(file, 0o755);
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "registry-mirror-"));
  daemonJson = path.join(dir, "etc", "docker", "daemon.json");
  restartLog = path.join(dir, "restarts");
  spawnSync("mkdir", ["-p", path.join(dir, "bin")]);
  stub(
    "sudo",
    '[ "$1" = -n ] && shift; [ -z "${STUB_NO_SUDO:-}" ] || exit 1; exec "$@"',
  );
  // STUB_RESTART_FAILS restarts fail before one succeeds.
  stub(
    "systemctl",
    `echo "$*" >> "${restartLog}"; [ "$(wc -l < "${restartLog}")" -gt "\${STUB_RESTART_FAILS:-0}" ]`,
  );
  stub(
    "dockerd",
    '[ "$1" = --validate ] && [ -s "$3" ] && [ -z "${STUB_INVALID:-}" ]',
  );
  stub(
    "docker",
    'if [ "$1" = ps ]; then printf "%s" "${STUB_RUNNING:-}"; else echo "docker $*"; fi',
  );
});

function run(env = {}) {
  return spawnSync("bash", [script], {
    encoding: "utf8",
    env: {
      PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
      RUNNER_OS: "Linux",
      REGISTRY_MIRROR: MIRROR,
      DOCKER_DAEMON_JSON: daemonJson,
      ...env,
    },
  });
}

const restarts = () =>
  existsSync(restartLog) ? readFileSync(restartLog, "utf8").trim() : "";
const config = () => JSON.parse(readFileSync(daemonJson, "utf8"));
const mode = () => statSync(daemonJson).mode & 0o777;

function writeConfig(content, fileMode = 0o644) {
  spawnSync("mkdir", ["-p", path.dirname(daemonJson)]);
  writeFileSync(daemonJson, content);
  chmodSync(daemonJson, fileMode);
}

describe("configure-registry-mirror.sh", () => {
  it("creates daemon.json with the mirror and restarts Docker", () => {
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(config(), { "registry-mirrors": [MIRROR] });
    assert.equal(mode(), 0o644);
    assert.equal(restarts(), "restart docker");
    assert.match(r.stdout, /docker info/);
  });

  it("keeps existing settings and mirrors, putting the new mirror first", () => {
    writeConfig(
      JSON.stringify({
        "exec-opts": ["native.cgroupdriver=cgroupfs"],
        "registry-mirrors": ["https://other.example"],
      }),
    );
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(config(), {
      "exec-opts": ["native.cgroupdriver=cgroupfs"],
      "registry-mirrors": [MIRROR, "https://other.example"],
    });
  });

  it("does not restart Docker when the mirror is already configured", () => {
    writeConfig(JSON.stringify({ "registry-mirrors": [MIRROR] }));
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(restarts(), "");
  });

  for (const [why, env] of [
    ["the input is empty", { REGISTRY_MIRROR: "" }],
    ["the runner is not Linux", { RUNNER_OS: "macOS" }],
    ["the input is not a URL", { REGISTRY_MIRROR: "mirror.gcr.io; rm -rf /" }],
    ["the input is a malformed URL", { REGISTRY_MIRROR: "https://[broken" }],
    ["dockerd rejects the configuration", { STUB_INVALID: "1" }],
    ["passwordless sudo is unavailable", { STUB_NO_SUDO: "1" }],
    ["containers are already running", { STUB_RUNNING: "abc123\n" }],
  ]) {
    it(`leaves Docker alone when ${why}`, () => {
      const r = run(env);
      assert.equal(r.status, 0, r.stderr);
      assert.ok(!existsSync(daemonJson), "daemon.json should not be written");
      assert.equal(restarts(), "");
    });
  }

  it("keeps the mode of an existing daemon.json", () => {
    writeConfig(JSON.stringify({ proxies: { "http-proxy": "http://u:p@proxy" } }), 0o600);
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(mode(), 0o600);
    assert.deepEqual(config()["registry-mirrors"], [MIRROR]);
    assert.deepEqual(
      readdirSync(path.dirname(daemonJson)),
      ["daemon.json"],
      "no temporary file is left behind",
    );
  });

  it("restores the previous configuration when Docker will not restart", () => {
    const original = JSON.stringify({ "log-level": "warn" });
    writeConfig(original);
    const r = run({ STUB_RESTART_FAILS: "1" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /::warning::Docker did not restart/);
    assert.deepEqual(config(), JSON.parse(original));
    assert.equal(restarts(), "restart docker\nrestart docker");
  });

  it("removes a daemon.json it created when Docker will not restart", () => {
    const r = run({ STUB_RESTART_FAILS: "1" });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!existsSync(daemonJson));
  });

  it("fails when Docker will not restart even with its previous configuration", () => {
    const r = run({ STUB_RESTART_FAILS: "2" });
    assert.notEqual(r.status, 0);
  });

  it("warns instead of failing on an invalid daemon.json", () => {
    writeConfig("{ not json");
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /::warning::.*not valid JSON/);
    assert.equal(readFileSync(daemonJson, "utf8"), "{ not json");
    assert.equal(restarts(), "");
  });
});
