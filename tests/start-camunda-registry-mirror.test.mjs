// Tests for actions/start-camunda/configure-registry-mirror.sh (camunda/sdk-infra#168).
//
// The script runs against stub `sudo`, `systemctl` and `docker` commands on PATH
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
  mkdtempSync,
  readFileSync,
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
  stub("sudo", 'exec "$@"');
  stub("systemctl", `echo "$*" >> "${restartLog}"`);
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

describe("configure-registry-mirror.sh", () => {
  it("creates daemon.json with the mirror and restarts Docker", () => {
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(config(), { "registry-mirrors": [MIRROR] });
    assert.equal(restarts(), "restart docker");
    assert.match(r.stdout, /docker info/);
  });

  it("keeps existing settings and mirrors, putting the new mirror first", () => {
    spawnSync("mkdir", ["-p", path.dirname(daemonJson)]);
    writeFileSync(
      daemonJson,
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
    spawnSync("mkdir", ["-p", path.dirname(daemonJson)]);
    writeFileSync(daemonJson, JSON.stringify({ "registry-mirrors": [MIRROR] }));
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(restarts(), "");
  });

  for (const [why, env] of [
    ["the input is empty", { REGISTRY_MIRROR: "" }],
    ["the runner is not Linux", { RUNNER_OS: "macOS" }],
    ["the input is not a URL", { REGISTRY_MIRROR: "mirror.gcr.io; rm -rf /" }],
    ["containers are already running", { STUB_RUNNING: "abc123\n" }],
  ]) {
    it(`leaves Docker alone when ${why}`, () => {
      const r = run(env);
      assert.equal(r.status, 0, r.stderr);
      assert.ok(!existsSync(daemonJson), "daemon.json should not be written");
      assert.equal(restarts(), "");
    });
  }

  it("warns instead of failing on an invalid daemon.json", () => {
    spawnSync("mkdir", ["-p", path.dirname(daemonJson)]);
    writeFileSync(daemonJson, "{ not json");
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /::warning::.*not valid JSON/);
    assert.equal(readFileSync(daemonJson, "utf8"), "{ not json");
    assert.equal(restarts(), "");
  });
});
