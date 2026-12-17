# start-camunda

Starts a Camunda Docker Compose stack for integration tests, then waits until
Camunda's health endpoint answers. Pair it with [`stop-camunda`](../stop-camunda/action.yml),
which captures the container logs and tears the stack down.

```yaml
integration:
  permissions:
    contents: read
    id-token: write # Vault login for the Docker Hub account
  steps:
    - uses: camunda/sdk-infra/actions/start-camunda@v1
      with:
        stack: full
        version: 8.10.0
        vault-addr: ${{ secrets.VAULT_ADDR }}
        vault-jwt-path: ${{ secrets.VAULT_JWT_PATH }}
        vault-jwt-role: ${{ secrets.VAULT_JWT_ROLE }}
        vault-jwt-audience: ${{ secrets.VAULT_JWT_AUDIENCE }}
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
| `vault-addr`, `vault-jwt-path`, `vault-jwt-role`, `vault-jwt-audience` | empty | Vault JWT login, from the repo's `VAULT_*` secrets. When set, the action logs in to Docker Hub with the team account before pulling. |
| `dockerhub-vault-path` | `secret/data/products/agentic-experience/ci/github-actions` | Vault secret with `REGISTRY_HUB_DOCKER_COM_USR` and `REGISTRY_HUB_DOCKER_COM_PSW_READ_ONLY`. |
| `registry-mirror` | `https://mirror.gcr.io` | Docker Hub registry mirror, used only for anonymous pulls. Empty disables it. |

## Docker Hub login

Docker Hub rate-limits pulls, and the shared GitHub runners share their
allowance, so busy periods fail `docker compose up` with
`429 Too Many Requests` (camunda/sdk-infra#168). With the `vault-*` inputs set,
the action reads the team's read-only Docker Hub account from Vault and runs
`docker login` first, so pulls count against that account instead.

- **The job needs `id-token: write`** for the Vault JWT login, and the repo's
  Vault role must be allowed to read `dockerhub-vault-path`.
- **Falls back rather than failing.** With no `vault-addr` (including fork and
  Dependabot PRs, which get no secrets), or when Vault or `docker login`
  fails, the action warns and pulls as the runner otherwise would.
- **Never logs in while a mirror is configured.** The daemon sends Docker Hub
  credentials to registry mirrors too, so if `docker info` lists any (or
  cannot be read), the action does not log in.

## Docker Hub registry mirror (anonymous pulls only)

When the runner has no Docker Hub credentials, the action adds
`registry-mirror` (Google's Docker Hub pull-through cache by default) to
`/etc/docker/daemon.json` and restarts the Docker daemon.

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

To opt out:

```yaml
- uses: camunda/sdk-infra/actions/start-camunda@v1
  with:
    registry-mirror: ''
```
