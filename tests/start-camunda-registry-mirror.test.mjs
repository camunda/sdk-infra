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
  mkdirSync,
  statSync,
  symlinkSync,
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
    `if [ "$1" = is-active ]; then [ -z "\${STUB_NOT_SYSTEMD:-}" ]; exit; fi
echo "$*" >> "${restartLog}"; [ "$(wc -l < "${restartLog}")" -gt "\${STUB_RESTART_FAILS:-0}" ]`,
  );
  stub(
    "dockerd",
    '[ "$1" = --validate ] && [ -s "$3" ] && [ -z "${STUB_INVALID:-}" ]',
  );
  stub(
    "docker",
    `case "$1" in
  ps) [ -z "\${STUB_PS_FAILS:-}" ] || exit 1; printf "%s" "\${STUB_RUNNING:-}" ;;
  info) [ -z "\${STUB_DOCKER_DOWN:-}" ] || exit 1
    # STUB_INFO_FAILS docker info calls fail before they succeed.
    n=$(( $(cat "${path.join(dir, "info-calls")}" 2> /dev/null || echo 0) + 1 )); echo "$n" > "${path.join(dir, "info-calls")}"
    [ "$n" -gt "\${STUB_INFO_FAILS:-0}" ] || exit 1
    if [[ "$3" == *json* ]]; then
      # The daemon's mirrors are what daemon.json says, unless a test overrides them.
      [ -z "\${STUB_ACTIVE_MIRRORS:-}" ] || { echo "$STUB_ACTIVE_MIRRORS"; exit 0; }
      jq -c '.["registry-mirrors"] // null' "${daemonJson}" 2> /dev/null || echo null
    elif [[ "$3" == *range* ]]; then printf "%s" "\${STUB_MIRROR_LIST:-}"
    else echo "docker $*"; fi ;;
  *) [ -z "\${STUB_DOCKER_DOWN:-}" ] || exit 1; echo "docker $*" ;;
esac`,
  );
});

function run(env = {}, { cwd, path: PATH } = {}) {
  return spawnSync("/bin/bash", [script], {
    encoding: "utf8",
    cwd,
    env: {
      PATH: PATH ?? `${path.join(dir, "bin")}:${process.env.PATH}`,
      RUNNER_OS: "Linux",
      REGISTRY_MIRROR: MIRROR,
      DOCKER_DAEMON_JSON: daemonJson,
      DOCKER_CONFIG: path.join(dir, "docker-config"),
      MIRROR_INFO_RETRY_DELAY: "0",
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
    ["running containers cannot be listed", { STUB_PS_FAILS: "1" }],
    ["Docker is not managed by systemd", { STUB_NOT_SYSTEMD: "1" }],
  ]) {
    it(`leaves Docker alone when ${why}`, () => {
      const r = run(env);
      assert.equal(r.status, 0, r.stderr);
      assert.ok(!existsSync(daemonJson), "daemon.json should not be written");
      assert.equal(restarts(), "");
    });
  }

  for (const [why, cfg] of [
    ["Docker Hub credentials are stored", JSON.stringify({ auths: { "https://index.docker.io/v1/": { auth: "x" } } })],
    ["a credential store is configured", JSON.stringify({ credsStore: "secretservice" })],
    ["the Docker config cannot be parsed", "{ not json"],
  ]) {
    it(`leaves Docker alone when ${why}`, () => {
      mkdirSync(path.join(dir, "docker-config"));
      writeFileSync(path.join(dir, "docker-config", "config.json"), cfg);
      const r = run();
      assert.equal(r.status, 0, r.stderr);
      assert.ok(!existsSync(daemonJson), "daemon.json should not be written");
      assert.equal(restarts(), "");
    });
  }

  describe("with Docker Hub credentials and the mirror left by an earlier run", () => {
    const withCredentials = () => {
      mkdirSync(path.join(dir, "docker-config"));
      writeFileSync(
        path.join(dir, "docker-config", "config.json"),
        JSON.stringify({ auths: { "https://index.docker.io/v1/": { auth: "x" } } }),
      );
    };

    it("removes the mirror, keeping other settings and mirrors", () => {
      withCredentials();
      writeConfig(JSON.stringify({ "log-level": "warn", "registry-mirrors": [`${MIRROR}/`, "https://other.example"] }));
      const r = run();
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(config(), { "log-level": "warn", "registry-mirrors": ["https://other.example"] });
      assert.equal(restarts(), "restart docker");
      assert.match(r.stdout, /::warning::.*https:\/\/other\.example, which will be sent/);
    });

    it("drops registry-mirrors when the mirror was the only one", () => {
      withCredentials();
      writeConfig(JSON.stringify({ "registry-mirrors": [MIRROR] }));
      const r = run();
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(config(), {});
    });

    for (const [why, env] of [
      ["containers are running", { STUB_RUNNING: "abc123\n" }],
      ["passwordless sudo is unavailable", { STUB_NO_SUDO: "1" }],
      ["Docker will not restart without it", { STUB_RESTART_FAILS: "1" }],
    ]) {
      it(`fails rather than pull through it when ${why}`, () => {
        withCredentials();
        const original = JSON.stringify({ "registry-mirrors": [MIRROR] });
        writeConfig(original);
        const r = run(env);
        assert.equal(r.status, 1);
        assert.match(r.stdout, /::error::.*would be sent the Docker Hub credentials/);
        assert.deepEqual(config(), JSON.parse(original));
      });
    }

    it("fails when the daemon has the mirror from outside daemon.json", () => {
      withCredentials();
      const r = run({ STUB_ACTIVE_MIRRORS: JSON.stringify([`${MIRROR}/`]) });
      assert.equal(r.status, 1);
      assert.match(r.stdout, /::error::.*does not configure it/);
    });

    it("retries a docker info that fails, then removes the mirror", () => {
      withCredentials();
      writeConfig(JSON.stringify({ "registry-mirrors": [MIRROR] }));
      const r = run({ STUB_INFO_FAILS: "2" });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(config(), {});
    });

    it("fails when the daemon's mirrors cannot be read", () => {
      withCredentials();
      writeConfig(JSON.stringify({ "registry-mirrors": [MIRROR] }));
      const r = run({ STUB_INFO_FAILS: "3" });
      assert.equal(r.status, 1);
      assert.match(r.stdout, /::error::Cannot read the Docker daemon's registry mirrors/);
      assert.equal(restarts(), "");
    });

    it("only warns about mirrors it did not add", () => {
      withCredentials();
      const original = JSON.stringify({ "registry-mirrors": ["https://other.example"] });
      writeConfig(original);
      const r = run();
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /::warning::.*other\.example/);
      assert.equal(readFileSync(daemonJson, "utf8"), original);
      assert.equal(restarts(), "");
    });
  });

  it("treats an installed pass or secretservice helper as Docker Hub credentials", () => {
    stub("docker-credential-secretservice", "exit 1");
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!existsSync(daemonJson), "daemon.json should not be written");
  });

  it("resolves a relative DOCKER_CONFIG from the directory it runs in", () => {
    mkdirSync(path.join(dir, "stack", "cfg"), { recursive: true });
    writeFileSync(
      path.join(dir, "stack", "cfg", "config.json"),
      JSON.stringify({ auths: { "https://index.docker.io/v1/": { auth: "x" } } }),
    );
    const r = run({ DOCKER_CONFIG: "./cfg" }, { cwd: path.join(dir, "stack") });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!existsSync(daemonJson), "daemon.json should not be written");
  });

  it("runs in the directory the stack is pulled from", () => {
    // A relative DOCKER_CONFIG must mean the same config here as for the pulls.
    const action = readFileSync(path.resolve(path.dirname(script), "action.yml"), "utf8");
    const step = action.split(/^    - name: /m).find((b) => b.startsWith("Configure Docker Hub registry mirror"));
    const start = action.split(/^    - name: /m).find((b) => b.startsWith("Start stack"));
    const dirOf = (b) => /^      working-directory: (.+)$/m.exec(b)?.[1];
    assert.ok(dirOf(start));
    assert.equal(dirOf(step), dirOf(start));
  });

  describe("without jq", () => {
    // Only the stubs and bash on PATH, so jq is missing.
    const noJq = () => {
      mkdirSync(path.join(dir, "shell"));
      symlinkSync("/bin/bash", path.join(dir, "shell", "bash"));
      return `${path.join(dir, "bin")}:${path.join(dir, "shell")}`;
    };

    it("warns and skips the mirror when the daemon has none", () => {
      const r = run({}, { path: noJq() });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /::warning::jq is not installed/);
    });

    it("fails when the daemon has a mirror it cannot check", () => {
      const r = run({ STUB_MIRROR_LIST: `${MIRROR}/ ` }, { path: noJq() });
      assert.equal(r.status, 1);
      assert.match(r.stdout, /::error::jq is not installed/);
    });
  });

  it("configures the mirror when only other registries have credentials", () => {
    mkdirSync(path.join(dir, "docker-config"));
    writeFileSync(path.join(dir, "docker-config", "config.json"), JSON.stringify({ auths: { "ghcr.io": { auth: "x" } } }));
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(config()["registry-mirrors"], [MIRROR]);
  });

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

  it("continues when the rollback restart fails but Docker is running", () => {
    const r = run({ STUB_RESTART_FAILS: "2" });
    assert.equal(r.status, 0, r.stderr);
  });

  it("fails when Docker is down even with its previous configuration", () => {
    const r = run({ STUB_RESTART_FAILS: "2", STUB_DOCKER_DOWN: "1" });
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /::error::Docker is not running/);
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
