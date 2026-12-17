#!/usr/bin/env bash
# Log in to Docker Hub with the team's read-only account, so pulls count
# against it rather than the shared runners' anonymous limit
# (camunda/sdk-infra#168). Any problem means pulling without the account (as
# the runner otherwise would), not failing.
#
# The daemon sends the Docker Hub credentials to every endpoint it pulls
# from, registry mirrors included, so it never logs in while a mirror is
# configured (or it cannot tell).
#
# Env:
#   VAULT_ADDR_SET      "true" when the caller passed vault-addr
#   IMPORT_OUTCOME      outcome of the Vault step
#   DOCKERHUB_USERNAME  account name from Vault
#   DOCKERHUB_TOKEN     read-only token from Vault
# Writes logged-in=true|false to $GITHUB_OUTPUT.
set -euo pipefail

logged_in=false
trap 'echo "logged-in=$logged_in" >> "$GITHUB_OUTPUT"' EXIT

if [ "${VAULT_ADDR_SET:-}" != true ]; then
  echo "No vault-addr (or a fork PR without secrets); pulling without the team Docker Hub account"
  exit 0
fi
if [ "${IMPORT_OUTCOME:-}" != success ] || [ -z "${DOCKERHUB_USERNAME:-}" ] || [ -z "${DOCKERHUB_TOKEN:-}" ]; then
  echo "::warning::Cannot read the Docker Hub account from Vault (does the job grant id-token: write?); pulling without it"
  exit 0
fi

if ! mirrors="$(docker info --format '{{json .RegistryConfig.Mirrors}}')" ||
  ! count="$(jq 'length' <<< "$mirrors")"; then
  echo "::warning::Cannot tell whether the Docker daemon uses a registry mirror; not logging in, so the Docker Hub credentials are not sent to one"
  exit 0
fi
if [ "$count" -gt 0 ]; then
  echo "::warning::The Docker daemon already uses registry mirrors $mirrors; not logging in, so the Docker Hub credentials are not sent to them"
  exit 0
fi

if docker login --username "$DOCKERHUB_USERNAME" --password-stdin <<< "$DOCKERHUB_TOKEN"; then
  logged_in=true
else
  echo "::warning::docker login failed; pulling without the team Docker Hub account"
fi
