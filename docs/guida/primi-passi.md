# Getting started

1. Prepare .env and start [Docker Compose](../compose.md), or install the chart on [Kubernetes](kubernetes.md).
2. Open http://127.0.0.1:3000/ and enter the admin token.
3. In Agents, edit the instructions and model of the General agent, or create a profile.
4. In Jobs, describe the goal, choose the agent and the Codex environment, then press Start job. The file space is chosen automatically; repository references are optional.
5. For code changes, connect the GitHub App in Connections. Repositories shows the accessible catalog; you can name repositories in the request without registering them.
6. For Linear, configure the app and complete OAuth in Connections; then create a link in Linear Rules.

To steer the result, say in the request whether you want analysis, changes or a PR. Creating a PR requires a GitHub App
installed with write access. Files belong to the job and remain after the environment is stopped.

## Guided path (recommended)

From the **Guided setup** page (or from the "Getting started" panel in Jobs) there are four steps, one question
per screen:

1. **Engine**: Codex or Claude Code. If it is not connected, you connect it there (Claude: paste the token).
2. **Agent**: starting role (developer, reviewer, custom), name and instructions.
3. **Environment**: an existing one or a new one (Node.js, Python or your own commands), with optional
   preparation and verification.
4. **Test**: creates everything and starts a job that changes nothing (introduction and tool versions).
   The first time it builds the environment image and may take a few minutes.

## Following a job

At the top of every job there is a strip with the steps (request, environment, approved plan, agent,
verification, delivery) and a line saying what is needed from you right now: approve the plan,
fix a cause and retry, check a result, or nothing. If the environment has an
invalid definition, the line tells you to fix it in Environments and press "Retry request": the job restarts with the updated environment.
