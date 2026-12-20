#!/usr/bin/env bash
# Pull the stack's Docker Hub images from the GHCR copy kept by
# .github/workflows/mirror-docker-images.yml, and tag each with its Docker Hub
# name. Compose only pulls images that are missing locally, so these are used
# as they are, and anything the copy lacks still comes from Docker Hub
# (camunda/sdk-infra#168). Every failure here is a fallback, never an error.
#
# Run in the compose directory. Env:
#   IMAGE_CACHE   registry prefix, e.g. ghcr.io/camunda/sdk-infra/docker-hub;
#                 empty disables this step
#   STACK_FILE  compose file to read the images from
set -euo pipefail

cache="${IMAGE_CACHE:-}"
cache="${cache%/}"

if [ -z "$cache" ]; then
  echo "image-cache is empty; pulling from Docker Hub"
  exit 0
fi

# Normalise to namespace/name:tag on Docker Hub, or fail for another registry
# or a digest reference. Must match dockerHubRef in
# .github/scripts/discover-mirror-images.mjs.
docker_hub_ref() {
  local image="$1" first rest name tag
  case "$image" in *@* | *[[:space:]]* | '') return 1 ;; esac
  first="${image%%/*}"
  if [ "$first" != "$image" ] && { [[ "$first" == *[.:]* ]] || [ "$first" = localhost ]; }; then
    case "$first" in
      docker.io | index.docker.io) image="${image#*/}" ;;
      *) return 1 ;;
    esac
  fi
  [[ "$image" == */* ]] || image="library/$image"
  rest="${image##*/}"
  if [[ "$rest" == *:* ]]; then
    name="${image%:*}"
    tag="${image##*:}"
  else
    name="$image"
    tag=latest
  fi
  [[ "$name" =~ ^[a-z0-9]+([._-][a-z0-9]+)*(/[a-z0-9]+([._-][a-z0-9]+)*)+$ ]] || return 1
  [[ "$tag" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || return 1
  echo "$name:$tag"
}

if ! images="$(docker compose -f "$STACK_FILE" config --images)"; then
  echo "::warning::Cannot list the stack's images; pulling from Docker Hub"
  exit 0
fi

while IFS= read -r image; do
  [ -n "$image" ] || continue
  if ! ref="$(docker_hub_ref "$image")"; then
    echo "$image is not a Docker Hub image; leaving it to compose"
    continue
  fi
  cached="$cache/$ref"
  if docker pull --quiet "$cached" > /dev/null 2>&1 && docker tag "$cached" "$image"; then
    echo "Pulled $image from $cached"
  else
    echo "$image is not in $cache; compose pulls it from Docker Hub"
  fi
done <<< "$images"
