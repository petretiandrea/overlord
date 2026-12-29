# 0010 Execution endpoint on Kubernetes: internal Service, separate port, per-execution credentials via stdin

## Context

During an execution the agent calls the controller: MCP tools (`/execution-tools`), Linear
(`/execution-linear`, since ADR 0033 `/execution-mcp/<provider>`) and the GitHub broker (`/execution-github-credentials`). Today these routes
live on the same port as the UI, API and webhooks, protected only by the execution token
(`OVERLORD_REPOSITORY_TOOLS_TOKEN`), which is created when the execution starts, lives in memory and
is revoked on release. On Kubernetes the agent runs in a Pod in the agents namespace, started via
`pods/exec`, which has no env field: the only env that can be set at creation is the Pod's, immutable
for the whole life of the Work. ADR 0004 forbids secrets in argv, and the argv of `pods/exec` ends up
in the API server audit log.

## Decision

1. **Internal Service**: agents reach the controller only through a ClusterIP Service. The chart sets
   `OVERLORD_EXECUTION_TOOLS_URL=http://<release>-execution.<namespace>.svc:<port>`
   (`.svc` suffix, never `cluster.local`). The Ingress never carries agent traffic.
2. **Separate port**: with `OVERLORD_EXECUTION_PORT` set, the execution routes live on a second
   listener and disappear from the main port. The chart turns it on; without the variable there is a
   single port (Compose unchanged). This way NetworkPolicies, which filter by port, can give the
   agents namespace only the execution endpoint.
3. **Per-execution token**: the execution token stays per execution, in memory, revoked on release.
   It does not enter the Work's Secret.
4. **Two paths for env**:
   - **Work Secret → `envFrom`** at Pod start: only credentials that are stable for the life of the
     Work (Claude OAuth token, git identity).
   - **exec stdin**: the per-execution variables (execution token, endpoint and GitHub broker URLs,
     leased Codex `auth.json`, ADR 0009). The `setsid` wrapper reads them from stdin, writes them to
     a 0600 file in `/tmp` (`emptyDir`), exports them and deletes the file before launching the
     agent. To the agent they are ordinary environment variables, as with `docker exec -e`.
   - The adapter does not resend over stdin the keys already present in the Secret; agent runtimes
     do not change.
5. **Controller restart**: in-memory tokens are lost, in-flight calls fail (connection
   refused/reset), no persistence and no retry. The core already fails those executions and release
   goes through the drain.
6. **Plain HTTP inside the cluster**: no TLS managed by the chart on this hop; protection is the
   separate port plus NetworkPolicy. Mesh or TLS is left to whoever manages the cluster.
7. **Single URL**: `OVERLORD_EXECUTION_TOOLS_URL` stays global. A controller on Kubernetes with
   external SSH environments is out of scope.

## Consequences

- Corrects decision 5 of "Controller, release and secrets on Kubernetes": the Work's Secret does not
  contain the execution token or the URLs, only the stable credentials.
- A stable credential rotated while a Work is running does not reach the Pod (already out of scope).
- The exec wrapper also becomes the point where the per-execution env enters the process: it must be
  covered by the contract suite on kind (no secret in argv or in `/proc/*/cmdline`).
- Agent network isolation can reason about a single controller port.

> Note (ADR 0014): point 1 is corrected. There is no separate `<release>-execution` Service: a single
> Service with the `http` and `execution` ports, hence
> `OVERLORD_EXECUTION_TOOLS_URL=http://<release>.<namespace>.svc:<executionPort>`.
