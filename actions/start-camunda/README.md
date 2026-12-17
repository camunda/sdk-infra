# start-camunda

Starts a Camunda Docker Compose stack for integration tests, then waits until
Camunda's health endpoint answers. Pair it with [`stop-camunda`](../stop-camunda/action.yml),
which captures the container logs and tears the stack down.

```yaml
- uses: camunda/sdk-infra/actions/start-camunda@v1
  with:
    stack: full
    version: 8.10.0
```

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `stack` | `simple` | `simple` (Camunda only) or `full` (Camunda, Elasticsearch and Connectors). |
| `version` | from `docker/.env` | Camunda image tag. |
| `connectors-version` | from `docker/.env` | Connectors bundle version. |
| `elastic-version` | from `docker/.env` | Elasticsearch version. |
| `max-attempts` | `60` | Health checks to make, 5 seconds apart. |
| `docker-dir` | the bundled `docker/` | Directory holding `docker-compose.yaml` and `docker-compose-full.yaml`. |
| `registry-mirror` | `https://mirror.gcr.io` | Docker Hub registry mirror for the Docker daemon. Empty disables it. |
| `image-cache` | `ghcr.io/camunda/sdk-infra/docker-hub` | Registry holding GHCR copies of the stack's Docker Hub images. Empty disables it. |

## GHCR image copy

Pulls from `mirror.gcr.io` still depend on Google's cache having the image,
and it serves moving tags such as `8.11-SNAPSHOT` poorly. So the action first
tries a copy on GitHub's own registry:

1. [`mirror-docker-images.yml`](../../.github/workflows/mirror-docker-images.yml)
   runs hourly in sdk-infra. It reads `docker/` on `main` and `stable/*` of
   each SDK repo, lists the `camunda/*` Docker Hub images the compose files
   use (resolving `.env` and `${VAR:-default}`), and copies any whose digest
   on Docker Hub has changed to `ghcr.io/camunda/sdk-infra/docker-hub/<image>:<tag>`.
2. Before `docker compose up`, this action lists the stack's images with
   `docker compose config --images`, pulls each Docker Hub image from
   `image-cache`, and tags it with its Docker Hub name. Compose only pulls
   images it does not already have, so it uses those as they are.

The SDKs' compose files need no change. Anything not in the copy (a tag
added since the last refresh, an image outside `camunda/*`, or everything
while the packages are still private) is pulled by compose as before, through
the registry mirror. A Docker Hub outage only stops the refresh, not CI.

A moving tag can be up to an hour (plus however long a failing refresh lasts)
behind Docker Hub. Set `image-cache: ''` if a job must test the very newest
`SNAPSHOT` build.

## Docker Hub registry mirror

Docker Hub rate-limits anonymous pulls, and the shared GitHub runners share
the anonymous allowance, so busy periods fail `docker compose up` with
`429 Too Many Requests` (camunda/sdk-infra#168). Before starting the stack, the
action therefore adds `registry-mirror` (Google's Docker Hub pull-through cache
by default) to `/etc/docker/daemon.json` and restarts the Docker daemon.

- **Anonymous pulls only.** The daemon sends any Docker Hub credentials it is
  given to every endpoint it tries, mirrors included. So the mirror is
  skipped when the Docker config (`$DOCKER_CONFIG/config.json`) holds Docker
  Hub credentials, uses a credential store, or cannot be parsed, and when a
  `pass` or `secretservice` credential helper is installed (the CLI uses one
  of those by default when the config has no credentials). GitHub-hosted
  runners ship with Docker Hub credentials there, so on them the mirror is
  never used. If an earlier anonymous run on a reused runner left the mirror
  configured, the action removes it and restarts Docker; if it cannot, the
  step fails rather than pull through the mirror with the credentials. Other
  mirrors it did not add are left alone, with a warning. Without `jq` the
  credentials cannot be checked, so the step fails if the daemon has any
  mirror and otherwise skips this one.
- **Docker Hub is still the fallback.** The daemon pulls from Docker Hub
  whenever the mirror does not have an image, so the mirror is never worse than
  pulling directly. Pinned versions (`8.10.0`) are served by the mirror; moving
  tags such as `8.11-SNAPSHOT` may be missing from it or stale, in which case
  those images come from Docker Hub, or a cached older build of the tag is used.
  Set `registry-mirror: ''` if a job must always get the newest build of a
  moving tag.
- **Existing settings are kept.** Other `daemon.json` keys and mirrors are
  preserved, with this mirror put first. The file keeps its mode and owner, so
  a private config (it can hold proxy credentials) stays private.
- **Linux runners only.** On other runners the step does nothing.
- **Falls back rather than failing.** If the mirror cannot be configured (no
  `jq`, no passwordless `sudo`, Docker not run by systemd, an unreadable,
  unwritable or invalid
  `daemon.json`, an input that is not a valid `http(s)` URL, or a config that
  `dockerd --validate` rejects), the action warns, leaves the daemon untouched
  and pulls from Docker Hub directly. It also skips the mirror when containers
  are already running (or cannot be listed), such as a job's service
  containers, because restarting the daemon would stop them. If Docker does
  not come back after the restart, the previous config is restored and Docker
  restarted again. The step fails only if Docker is still not running then,
  since the stack could not start without it anyway.

The configured mirrors are printed from `docker info` in the
"Configure Docker Hub registry mirror" step.

To opt out of either:

```yaml
- uses: camunda/sdk-infra/actions/start-camunda@v1
  with:
    image-cache: ''
    registry-mirror: ''
```
