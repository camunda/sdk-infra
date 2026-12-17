#!/usr/bin/env bash
# Point the Docker daemon at a Docker Hub registry mirror, so image pulls stop
# counting against Docker Hub's anonymous rate limit on shared runners
# (camunda/sdk-infra#168). The daemon falls back to Docker Hub for anything the
# mirror lacks, so a miss is never worse than not using the mirror.
#
# Every problem that stops the mirror being configured is a warning, not a
# failure: the stack can still be pulled from Docker Hub directly. The one
# exception is a daemon that is not running even with its original
# configuration restored, since nothing can start without Docker.
#
# Only for anonymous pulls: the daemon sends any Docker Hub credentials it is
# given to every endpoint it tries, mirrors included. GitHub-hosted runners
# ship with Docker Hub credentials in ~/.docker/config.json, so there the
# mirror is not added. If an earlier anonymous run on a reused runner left it
# in place, it is removed instead, and anything that stops that is an error:
# pulling would send the credentials to the mirror.
#
# Env:
#   REGISTRY_MIRROR     mirror URL; empty disables this step
#   DOCKER_DAEMON_JSON  daemon config path (default /etc/docker/daemon.json)
#   MIRROR_INFO_RETRY_DELAY  seconds between docker info retries (default 2)
set -euo pipefail

mirror="${REGISTRY_MIRROR:-}"
daemon_json="${DOCKER_DAEMON_JSON:-/etc/docker/daemon.json}"

mode=add
skip() {
  if [ "$mode" = remove ]; then
    echo "::error::$1, so registry mirror $mirror cannot be removed and would be sent the Docker Hub credentials"
    exit 1
  fi
  echo "::warning::$1; pulling from Docker Hub directly"
  exit 0
}

if [ -z "$mirror" ]; then
  echo "registry-mirror is empty; pulling from Docker Hub directly"
  exit 0
fi
if [ "${RUNNER_OS:-}" != "Linux" ]; then
  echo "Not a Linux runner (${RUNNER_OS:-unknown}); leaving the Docker daemon config alone"
  exit 0
fi
# Scheme, host, optional port and path: nothing the daemon could reject.
if ! [[ "$mirror" =~ ^https?://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$ ]]; then
  skip "registry-mirror '$mirror' is not a valid http(s) URL"
fi
if ! command -v jq > /dev/null; then
  # Without jq the credentials cannot be checked, so a mirror an earlier run
  # left behind (or any other) might be sent them.
  if ! active="$(docker info --format '{{range .RegistryConfig.Mirrors}}{{.}} {{end}}')"; then
    echo "::error::jq is not installed and the Docker daemon's registry mirrors cannot be read, so cannot tell whether Docker Hub credentials would be sent to one"
    exit 1
  fi
  if [ -n "${active// /}" ]; then
    echo "::error::jq is not installed, so cannot tell whether Docker Hub credentials would be sent to registry mirrors $active"
    exit 1
  fi
  skip "jq is not installed"
fi
# A credential store cannot be inspected, so it counts as holding Docker Hub
# credentials, as does a config that cannot be parsed. So does an installed
# pass or secretservice helper: with no credentials in the config, the CLI
# picks one of those as its store without being told to. Run this in the
# directory the pulls run in, so a relative DOCKER_CONFIG resolves the same.
docker_config="${DOCKER_CONFIG:-$HOME/.docker}/config.json"
has_credentials() {
  if command -v docker-credential-pass > /dev/null || command -v docker-credential-secretservice > /dev/null; then
    return 0
  fi
  [ -s "$docker_config" ] &&
    ! jq -e '(.credsStore // "") == "" and ((.auths // {}) | keys | map(select(test("(^|//)(index\\.)?docker\\.io(/|$)"))) | length == 0) and ((.credHelpers // {}) | keys | map(select(test("docker\\.io"))) | length == 0)' "$docker_config" > /dev/null
}
if has_credentials; then
  # An unreadable mirror list is not an empty one: fail rather than risk
  # pulling through a mirror left by an earlier run.
  active=''
  for attempt in 1 2 3; do
    if active="$(docker info --format '{{json .RegistryConfig.Mirrors}}' 2> /dev/null)" &&
      jq -e 'type == "array" or . == null' <<< "$active" > /dev/null 2>&1; then
      break
    fi
    active=''
    [ "$attempt" -eq 3 ] || sleep "${MIRROR_INFO_RETRY_DELAY:-2}"
  done
  if [ -z "$active" ]; then
    echo "::error::Cannot read the Docker daemon's registry mirrors, so cannot tell whether Docker Hub credentials would be sent to one"
    exit 1
  fi
  others="$(jq -r --arg m "$mirror" '[.[]? | select(rtrimstr("/") != ($m | rtrimstr("/")))] | join(", ")' <<< "$active" 2> /dev/null)" || others=''
  if [ -n "$others" ]; then
    echo "::warning::The Docker daemon uses registry mirrors $others, which will be sent any Docker Hub credentials"
  fi
  if ! jq -e --arg m "$mirror" 'any(.[]?; rtrimstr("/") == ($m | rtrimstr("/")))' <<< "$active" > /dev/null 2>&1; then
    echo "Docker Hub credentials may be configured ($docker_config or a credential helper); not configuring a registry mirror, which would be sent them"
    exit 0
  fi
  echo "Docker Hub credentials may be configured ($docker_config or a credential helper); removing registry mirror $mirror, which an earlier run configured"
  mode=remove
fi
# -n: with no passwordless sudo, fail instead of waiting for a password.
sudo -n true 2> /dev/null || skip "passwordless sudo is not available"

# Restarting the daemon stops every running container, such as a job's
# service containers. Rather than take those down, do without the mirror.
running="$(docker ps -q)" || skip "Cannot list running containers"
[ -z "$running" ] || skip "Containers are already running, so Docker is not restarted to change the registry mirrors"
# The daemon is restarted through systemd, so it has to be managing it.
sudo -n systemctl is-active --quiet docker || skip "Docker is not an active systemd service"

existed=false
current='{}'
if sudo -n test -e "$daemon_json"; then
  existed=true
  current="$(sudo -n cat "$daemon_json")" || skip "Cannot read $daemon_json"
  [ -n "$current" ] || current='{}'
fi

# $m is a jq variable, not a shell one.
# shellcheck disable=SC2016
if [ "$mode" = add ]; then
  # Put the mirror first and keep any mirrors and settings already configured.
  filter='.["registry-mirrors"] = ([$m] + ((.["registry-mirrors"] // []) - [$m]))'
else
  # Drop the mirror (with or without a trailing slash) and keep the rest.
  filter='.["registry-mirrors"] = [(.["registry-mirrors"] // [])[] | select(rtrimstr("/") != ($m | rtrimstr("/")))]
    | if .["registry-mirrors"] == [] then del(.["registry-mirrors"]) else . end'
fi
updated="$(jq --arg m "$mirror" "$filter" <<< "$current")" || skip "$daemon_json is not valid JSON"

if [ "$(jq -S . <<< "$current")" = "$(jq -S . <<< "$updated")" ]; then
  # Removing: the daemon has the mirror from somewhere other than daemon.json.
  [ "$mode" = add ] || skip "$daemon_json does not configure it"
  echo "Registry mirror $mirror is already configured"
  docker info --format 'Registry mirrors: {{.RegistryConfig.Mirrors}}'
  exit 0
fi

tmp=''
cleanup() { [ -z "$tmp" ] || sudo -n rm -f "$tmp" || true; }
trap cleanup EXIT

# Replace $daemon_json with $1 atomically. The temporary file is created
# private and, for an existing config, takes on its mode and owner, so a 0600
# config (it can hold proxy credentials) never becomes world-readable.
replace_config() {
  sudo -n mkdir -p "$(dirname "$daemon_json")" &&
    tmp="$(sudo -n mktemp "$daemon_json.XXXXXX")" || return 1
  if [ "$existed" = true ]; then
    sudo -n cp -p "$daemon_json" "$tmp" || return 1
  else
    sudo -n chmod 644 "$tmp" || return 1
  fi
  sudo -n tee "$tmp" <<< "$1" > /dev/null &&
    sudo -n mv "$tmp" "$daemon_json" &&
    tmp=''
}

# Catch anything else the daemon would refuse before it is restarted with it.
if command -v dockerd > /dev/null; then
  candidate="$(mktemp)"
  printf '%s\n' "$updated" > "$candidate"
  if ! sudo -n dockerd --validate --config-file "$candidate" > /dev/null 2>&1; then
    rm -f "$candidate"
    skip "dockerd rejects the updated configuration"
  fi
  rm -f "$candidate"
fi

replace_config "$updated" || skip "Cannot write $daemon_json"

if ! sudo -n systemctl restart docker; then
  echo "::warning::Docker did not restart with the updated registry mirrors; restoring the previous configuration"
  if [ "$existed" = true ]; then
    replace_config "$current" || echo "::warning::Cannot restore $daemon_json"
  else
    sudo -n rm -f "$daemon_json" || echo "::warning::Cannot remove $daemon_json"
  fi
  if ! sudo -n systemctl restart docker && ! docker info > /dev/null 2>&1; then
    echo "::error::Docker is not running after restoring its previous configuration"
    exit 1
  fi
  # The restored configuration has the mirror back.
  [ "$mode" = add ] || skip "Docker did not restart without it"
  exit 0
fi

if [ "$mode" = remove ] &&
  ! docker info --format '{{json .RegistryConfig.Mirrors}}' |
  jq -e --arg m "$mirror" 'all(.[]?; rtrimstr("/") != ($m | rtrimstr("/")))' > /dev/null; then
  skip "the Docker daemon still reports it after the restart"
fi
docker info --format 'Registry mirrors: {{.RegistryConfig.Mirrors}}'
