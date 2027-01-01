# Environments

An environment is where an agent runs: an execution backend, a network mode, the capabilities it offers and a
**blueprint**, the recipe of its image. Environments are edited in Settings → Environments and stored in the
`environments` section of the settings ([reference](reference/settings.md#environments)). A Team names the default
one; a manual start may pick another.

| Backend      | Where the environment runs                                      | Image                                              |
| ------------ | --------------------------------------------------------------- | -------------------------------------------------- |
| `docker`     | A container on the controller's Docker daemon (Compose: Docker in Docker) | Built from the blueprint, content-addressed |
| SSH backends | A container on a remote machine running Docker                  | Built there the same way                           |
| `kubernetes` | A Pod in the agents namespace, with a PVC for the Workspace     | Never built: `base` must exist in a registry       |

| Network     | What the agent can reach                                                          |
| ----------- | --------------------------------------------------------------------------------- |
| `isolated`  | Nothing: no internet, no DNS, no controller. No agent can work there.             |
| `egress`    | The internet and the controller's execution endpoint. Requires `execution.allowNetworkEgress`. On Kubernetes, private ranges stay excluded when the chart's NetworkPolicies are on. |

## Docker environments

A Docker environment is defined in **exactly one way**: its `blueprint`. The blueprint brings together
toolchain, setup, verification and limits.

```json
"environments": [
  {
    "id": "py",
    "backend": "docker",
    "capabilities": ["exec"],
    "network": "egress",
    "configuration": { "user": "1000:1000" },
    "blueprint": {
      "base": "python:3.13-bookworm",
      "initialize": ["apt-get update && apt-get install -y git gh nodejs npm", "pip install uv"],
      "setup": ["uv sync"],
      "verify": ["uv run ruff check .", "uv run pytest"],
      "env": { "PYTHONUNBUFFERED": "1" },
      "cache": true,
      "cpus": "2",
      "memory": "4g"
    }
  }
]
```

| Field            | When it applies    | Meaning                                                                                                                                                                                   |
| ---------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `base`           | build              | Starting image, any toolchain. Must have `git`, `gh`, `node` and the agent CLI. The seed uses `overlord-default:codex-node24` (prepared by Compose).                                      |
| `initialize`     | build, once        | Shell commands as root with network (runtime, system packages). Never in a session.                                                                                                       |
| `setup`          | per checkout       | Run once per checkout and per revision of the commands, right after `checkout_repository`. The outcome is in the response; it does not block the agent. Runs again in every verification. |
| `verify`         | `run_verification` | Run by Overlord on a fresh clone of `HEAD`, result and SHA recorded on the Work. With `execution.requireVerification`, PRs are denied until all commands pass on the latest commit.       |
| `env`            | every command      | Non-secret variables.                                                                                                                                                                     |
| `cache`          | every command      | Persistent volume at `/cache` with npm, pnpm, yarn, pip, uv, go, cargo, gradle and maven already pointed there.                                                                           |
| `timeoutMs`      | setup/verify       | Per-command timeout (default 600000).                                                                                                                                                     |
| `cpus`, `memory` | runtime            | Container limits (default 2 and 4g).                                                                                                                                                      |
| `maxAgeHours`    | startup            | Rebuilds the image if older (default 168).                                                                                                                                                |

The browser is not a separate image: an environment with `capabilities: ["exec", "browser"]` must
install it in its own `initialize`, for example
`npm install -g @playwright/mcp && npx --yes playwright install --with-deps chromium` with
`PLAYWRIGHT_BROWSERS_PATH=/opt/playwright` in `env`. Without `playwright-mcp` the execution fails with
`unsupported_capability`.

## How it becomes an image

- The image is **derived and content-addressed**: `overlord-blueprint:<hash>` of the Dockerfile generated from
  `base` and `initialize`. Changing only `setup`, `verify`, `env` or `cache` rebuilds nothing.
- At startup Overlord prepares the images of all environments (and rebuilds those older than
  `maxAgeHours`). If you add or change an environment while running, the first execution builds it: the
  build is shared and continues even if that allocation times out, so the next
  attempt finds it ready.
- It also works on SSH backends with remote Docker: the Dockerfile travels over stdin, with no context.

## Check before spawn

In **Environments**, opening a Docker environment, "Environment check" answers "can an agent start
here?" without starting anything. It checks together: definition (valid blueprint), permissions and credentials
of the active agents (`claude.login`/`codex.login` and the linked access), image (built,
up to date with respect to the base, with `git`, `gh`, `node` and the agent program) and GitHub. Each
problem has its own sentence and what to do; missing GitHub is a warning, not a block. If the image
is missing, "Build image" prepares it in the background. Same answer from the API:
`GET /spawn-check?environmentId=…&agentId=…`.

The derived image records the identity of the base it came from: if the base is rebuilt, the
first execution (or the check) detects it and also rebuilds the derived one.

## One environment, one toolchain

`setup` and `verify` apply to **every** repository of the Work. Repositories with different commands go on
different environments (and different Teams and Intake rules). There is no organization/repository level as in Devin.

## Toolchain detected from the repository

When a Work is created that names a GitHub repository (a URL in the text, or a "reference repository"
in the Intake rule), Overlord reads a few version files with a read-only token of the
App and adds to the environment the installation steps for the toolchain found:

| File                                                    | Toolchain | What is added                                                                         |
| ------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------- |
| `go.mod`, `.go-version`                                 | Go        | Go 1.24 in `/usr/local`; a newer `go.mod` is served by Go's automatic download        |
| `package.json`, `.nvmrc`, `.node-version`               | Node      | nothing: Node 24 is already in the base image                                         |
| `.python-version`, `pyproject.toml`, `requirements.txt` | Python    | Debian's `python3`, `pip`, `venv` (the requested version is read but not yet honored) |

The repository content only chooses **one of the fixed presets**: no command is ever taken from the
repository. The Work keeps the environment thus extended, so the image is the one it needs
(it becomes a new image, built at the first Work) and an already created Work does not change. A
repository not visible to the App, an error or more than 10 seconds add nothing. It is turned off with
`execution.detectToolchains: false`. If the environment already installs the toolchain by hand, the steps are
not duplicated only if identical to the presets.

## Shared cache: risk

The `/cache` volume is shared among Works that use the same image. A cache poisoned by a
hostile repository can be read by another. Use distinct blueprints (and therefore caches) for
repositories with different trust levels, or `cache: false`.

## Comparison with Devin

| Devin                                       | Overlord                                                                                |
| ------------------------------------------- | --------------------------------------------------------------------------------------- |
| Blueprint, build, snapshot                  | `blueprint`, build, `overlord-blueprint:<hash>` image                                   |
| `initialize`                                | `initialize`                                                                            |
| `maintenance`                               | `setup`                                                                                 |
| `knowledge` (references, not executed)      | per-repository notes and playbooks/skills; `verify` is instead **executed** by Overlord |
| Enterprise/organization/repository levels   | one level: the environment                                                              |
| Snapshot with repositories and dependencies | not done: repositories are cloned for every Work, the cache shortens installation       |
| Encrypted secrets                           | not done                                                                                |

## Kubernetes environments

Kubernetes never builds images, so `initialize` and `maxAgeHours` are refused: put what you need in an image of
your own and name it in `base`. The readiness check looks the image up in its registry before a Work starts.

An environment whose `base` is the Overlord agent image, with any tag, follows the controller: its Pods run the
agent image of the running release, and toolchain detection picks the `-go`, `-python` or `-go-python` variant
instead of installing anything. To stay on a version of your own, publish it under another repository. Resources
default to the chart's `agents.resources`; `cpus` and `memory` in the blueprint override them. See
[Kubernetes](install-kubernetes.md).

## Not done

Snapshots with repositories already inside, support services (databases, queues), Docker inside the environment,
project secrets, blueprints inside the repository (untrusted content: approval would be needed),
multiple levels and differential builds.
