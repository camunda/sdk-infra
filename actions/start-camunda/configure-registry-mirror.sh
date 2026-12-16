#!/usr/bin/env bash
# Point the Docker daemon at a Docker Hub registry mirror, so image pulls stop
# counting against Docker Hub's anonymous rate limit on shared runners
# (camunda/sdk-infra#168). The daemon falls back to Docker Hub for anything the
# mirror lacks, so a miss is never worse than not using the mirror.
#
# Every problem that stops the mirror being configured is a warning, not a
# failure: the stack can still be pulled from Docker Hub directly.
#
# Env:
#   REGISTRY_MIRROR     mirror URL; empty disables this step
#   DOCKER_DAEMON_JSON  daemon config path (default /etc/docker/daemon.json)
set -euo pipefail

mirror="${REGISTRY_MIRROR:-}"
daemon_json="${DOCKER_DAEMON_JSON:-/etc/docker/daemon.json}"

if [ -z "$mirror" ]; then
  echo "registry-mirror is empty; pulling from Docker Hub directly"
  exit 0
fi
if [ "${RUNNER_OS:-}" != "Linux" ]; then
  echo "Not a Linux runner (${RUNNER_OS:-unknown}); leaving the Docker daemon config alone"
  exit 0
fi
if ! [[ "$mirror" =~ ^https?://[^[:space:]]+$ ]]; then
  echo "::warning::registry-mirror '$mirror' is not an http(s) URL; pulling from Docker Hub directly"
  exit 0
fi
if ! command -v jq > /dev/null; then
  echo "::warning::jq is not installed; cannot configure the registry mirror"
  exit 0
fi

# Restarting the daemon stops every running container, such as a job's
# service containers. Rather than take those down, do without the mirror.
running="$(docker ps -q)"
if [ -n "$running" ]; then
  echo "::warning::Containers are already running; not restarting Docker to add the registry mirror"
  exit 0
fi

current='{}'
if sudo test -s "$daemon_json"; then
  current="$(sudo cat "$daemon_json")"
fi

# Put the mirror first and keep any mirrors and settings already configured.
if ! updated="$(jq --arg m "$mirror" \
  '.["registry-mirrors"] = ([$m] + ((.["registry-mirrors"] // []) - [$m]))' \
  <<< "$current")"; then
  echo "::warning::$daemon_json is not valid JSON; leaving it alone"
  exit 0
fi

if [ "$(jq -S . <<< "$current")" = "$(jq -S . <<< "$updated")" ]; then
  echo "Registry mirror $mirror is already configured"
else
  sudo mkdir -p "$(dirname "$daemon_json")"
  sudo tee "$daemon_json.new" <<< "$updated" > /dev/null
  sudo mv "$daemon_json.new" "$daemon_json"
  sudo systemctl restart docker
fi

docker info --format 'Registry mirrors: {{.RegistryConfig.Mirrors}}'
