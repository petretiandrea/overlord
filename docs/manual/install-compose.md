# Docker Compose

Compose starts the Overlord controller, the Docker TLS worker and the Cloudflare tunnel.
The volumes overlord_data, docker_data and docker_certs hold configuration, files,
images and certificates. Do not connect more than one controller to the same volume.

## Preparation

Docker Desktop with Linux containers and Compose 2.24+. Copy .env.example to .env:

| Variable                      | Use                                             |
| ----------------------------- | ----------------------------------------------- |
| OVERLORD_API_TOKEN            | Random admin token for UI/API                   |
| CODEX_AUTH_FILE               | Absolute path of the host's Codex auth.json     |
| CLOUDFLARE_TUNNEL_TOKEN       | Cloudflare tunnel token                         |
| OVERLORD_ORCHESTRATION_CONFIG | Initial seed, default deploy/orchestration.json |

On Windows use a path with forward slashes and quotes if it contains spaces.
The Codex auth is mounted read-only and copied to the private home in the volume.

```sh
docker compose config --quiet
docker compose up -d --build
docker compose ps
```

Console: http://127.0.0.1:3000/. Enter the admin token.
The tunnel must route the public hostname to http://overlord:3000.
Use a public HTTPS hostname for Linear/GitHub callbacks.

## Initial configuration

The seed is copied only on first start to /overlord/data/orchestration.json and imported once into the database
(ADR 0023). After that the file is ignored: change settings in the console (Settings → Security, Limits and backends).
The Agents catalog lives in execution.db; the JSON configuration contains agents: [].
The only initial profile: General agent. The only initial source: empty folder.
No demo repository, Intake rule or Team is imported.

The controller prepares the default Codex image in the worker if missing.
The healthcheck allows up to ten minutes for the initial preparation.
No AI call starts without a job.

Configure agents in Agents, connections in Integrations, storage in Settings → Repositories.
That tab also shows the GitHub App catalog: no mandatory registration.
Each Work can add multiple checkouts in its own workspace during execution.
After the Linear OAuth installation, the organization entry point appears in Settings → Triggers.
Create an explicit Intake rule before delegating issues or mentioning the bot.

The repository tools endpoint is resolved automatically on the private Compose network.
For external SSH compute, set `OVERLORD_EXECUTION_TOOLS_URL` in `.env.orchestration`
with the controller's HTTPS URL reachable from the compute. The endpoint uses temporary per-execution tokens,
distinct from the admin API token. Git author and committer use the GitHub App bot;
managed push rejects new commits with a different identity.

Console changes persist in the database. Permissions, budgets, limits, network access, outbound integrations,
folder retention, automations, "Run Works" and remote machines apply without a restart. Only switching the local
Docker or Kubernetes backend on or off waits for one (the console offers it, and refuses while a Work runs). To
pause, turn off "Run Works" in Settings → Limits and backends, or drain the engine (`POST /engine/drain`).
A remote machine can be saved only when the controller already has its key variables, and removed only when nothing
of it is left: no execution, environment or workspace.

Optional secrets of configured adapters can be defined in .env.orchestration,
a file ignored by Git. After changing variables, recreate the controller.

## Storage and isolation

Core and agents are separated: compute mounts only its own workspace.
Database, admin home and Docker socket are not mounted in the compute.
The worker uses TLS, the daemon port is not published. Preflight verifies shared durable paths.
Checkouts and folders are assigned to the configured non-root UID:GID.

execution.db contains the agent catalog and core state.
state.db keeps OAuth credentials and the Linear inbox.
Restart does not import data from external directories or other formats.

## SSH

Prepare a directory with id_ed25519 and a verified known_hosts.
Set OVERLORD_SSH_DIRECTORY in .env, register the backend/workspace provider
in the configuration and always use both Compose files:

```sh
docker compose -f compose.yaml -f compose.ssh.yaml up -d --build
```

The key is copied into a private 0600 tmpfs; no SSH port is published.

## Verification

```powershell
$env:OVERLORD_V4_COMPOSE_TEST = "1"
node --import tsx --test --test-reporter=spec test/compose-runtime-v4.test.ts
```

The isolated fixture verifies TLS, non-root writes, restart and file archive/restore.
It does not use AI or provider writes.

docker compose down preserves volumes. Adding -v deletes persistent data and credentials.

## Safe release

```powershell
node deploy/release.mjs            # tag = short SHA of HEAD
node deploy/release.mjs --dry-run  # shows the commands without running them
```

Sequence: build (service active) → `POST /engine/drain` (no new executions; outgoing deliveries continue) → wait for `active == 0` from `GET /engine/status` (30 min timeout, then `resume` and no swap) → `up -d --wait` with `OVERLORD_IMAGE_TAG` → `/health` check. If it fails, restore the `overlord:previous` image. `queued` executions stay in the database and restart after the swap. It never uses `down -v`. The token is read from `OVERLORD_API_TOKEN` or `.env`.

`POST /engine/resume` cancels a manual drain. The drain is in memory: a restart resets it.
