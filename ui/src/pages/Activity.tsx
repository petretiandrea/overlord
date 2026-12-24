import { useEffect, useRef, useState } from "react";
import type { Work, OrchestrationConfig } from "@overlord/core/domain";
import { api, stream, type BackendInfo } from "../api";
import { Badge, Empty, Notice, PageHeader, Panel } from "../components";
import { WorkDetailView, type WorkDetail } from "./WorkDetail";
import { GettingStarted } from "./GettingStarted";

type Row = Work & { title: string; executions: number; pendingInputs: number };
const fromUrl = () => new URLSearchParams(location.search).get("work") ?? "";
const matchesBackend = (backends: BackendInfo[], provider: string | undefined, backend: string) =>
  (provider ?? "directory") ===
  (backends.find((entry) => entry.key === backend)?.workspaceProvider ?? backend);
export function ActivityPage() {
  const [rows, setRows] = useState<Row[]>([]),
    [catalog, setCatalog] = useState<OrchestrationConfig>(),
    [backends, setBackends] = useState<BackendInfo[]>([]);
  const [selected, setSelected] = useState(fromUrl),
    [detail, setDetail] = useState<WorkDetail>();
  const [agentId, setAgent] = useState(""),
    [environmentId, setEnvironment] = useState(""),
    [workspaceId, setWorkspace] = useState(""),
    [profileId, setProfile] = useState("");
  const [prompt, setPrompt] = useState(""),
    [hints, setHints] = useState(""),
    [search, setSearch] = useState("");
  const [enabled, setEnabled] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const creationKey = useRef(crypto.randomUUID());
  const currentSelection = useRef(selected);
  currentSelection.current = selected;
  async function refresh() {
    const [works, envelope, status, registered] = await Promise.all([
      api<Row[]>("/work"),
      api<{ configuration: OrchestrationConfig }>("/orchestration/configuration"),
      api<{ enabled: boolean }>("/engine/status"),
      api<BackendInfo[]>("/backends"),
    ]);
    setBackends(registered);
    setRows(works);
    setCatalog(envelope.configuration);
    setEnabled(status.enabled);
    setAgent(
      (current) =>
        current || envelope.configuration.agents.find((agent) => agent.enabled !== false)?.id || "",
    );
    setEnvironment(
      (current) =>
        current ||
        envelope.configuration.environments.find(
          (environment) => environment.id === "codex-default",
        )?.id ||
        envelope.configuration.environments[0]?.id ||
        "",
    );
  }
  function select(id: string) {
    const url = new URL(location.href);
    if (id) url.searchParams.set("work", id);
    else url.searchParams.delete("work");
    history.pushState(null, "", url.pathname + url.search);
    setDetail(undefined);
    setSelected(id);
    setError("");
  }
  useEffect(() => {
    const pop = () => setSelected(fromUrl());
    addEventListener("popstate", pop);
    return () => removeEventListener("popstate", pop);
  }, []);
  useEffect(() => {
    let mounted = true;
    const poll = () =>
      void refresh().catch((error) => {
        if (mounted) setError(String(error));
      });
    poll();
    const timer = setInterval(poll, 5000);
    return () => {
      mounted = false;
      clearInterval(timer);
    };
  }, []);
  useEffect(() => {
    setDetail(undefined);
    if (!selected) return;
    let mounted = true;
    const path = `/work/${encodeURIComponent(selected)}`;
    const poll = () =>
      void api<WorkDetail>(path)
        .then((value) => {
          if (mounted) setDetail(value);
        })
        .catch((error) => {
          if (mounted) setError(String(error));
        });
    // Live stream; if it drops or is blocked by a proxy, fall back to polling.
    const abort = new AbortController();
    let timer: ReturnType<typeof setInterval> | undefined;
    const fallback = () => {
      if (!mounted || timer) return;
      poll();
      timer = setInterval(poll, 3000);
    };
    stream<WorkDetail>(
      path + "/events",
      (value) => {
        if (mounted) setDetail(value);
      },
      abort.signal,
    ).then(fallback, fallback);
    return () => {
      mounted = false;
      abort.abort();
      if (timer) clearInterval(timer);
    };
  }, [selected]);
  async function run(action: () => Promise<void>) {
    if (busy) return false;
    setBusy(true);
    setError("");
    try {
      await action();
      await refresh();
      const id = currentSelection.current;
      if (id) {
        const value = await api<WorkDetail>(`/work/${encodeURIComponent(id)}`);
        if (currentSelection.current === id) setDetail(value);
      }
      return true;
    } catch (error) {
      setError(String(error));
      return false;
    } finally {
      setBusy(false);
    }
  }
  const environment = catalog?.environments.find((item) => item.id === environmentId);
  const workspaces =
    catalog?.workspaces.filter(
      (item) => environment && matchesBackend(backends, item.provider, environment.backend),
    ) ?? [];
  const chosenWorkspace = workspaces.find((item) => item.id === workspaceId) ?? workspaces[0];
  const visible = rows.filter((row) =>
    (row.title + " " + (row.resource.display ?? "") + " " + row.route.agent.name)
      .toLowerCase()
      .includes(search.toLowerCase()),
  );
  const title = selected
    ? (rows.find((row) => row.id === selected)?.title ??
      detail?.work.resource.title ??
      detail?.work.resource.display ??
      "Work")
    : "New Work";
  return (
    <>
      <PageHeader
        eyebrow="WORKS"
        title={title}
        description={
          selected
            ? "Conversation, plan and results of the same assignment."
            : "Describe what the agent should do: it gathers context, works in an isolated environment and returns the result to you."
        }
        action={
          selected ? (
            <button className="button" onClick={() => select("")}>
              New Work
            </button>
          ) : undefined
        }
      />
      {error && <Notice tone="error">{error}</Notice>}
      {!selected && <GettingStarted />}
      {!enabled && (
        <Notice>
          Engine paused: requests are kept in the queue. It can be enabled in the Compose
          configuration.
        </Notice>
      )}
      <div className="work-layout">
        <aside className="work-navigation" aria-label="Works list">
          <Panel title="Works">
            <button className="button button-primary work-new" onClick={() => select("")}>
              + New Work
            </button>
            <label className="work-search">
              Search Works
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Title or issue"
              />
            </label>
            <div className="work-list">
              {visible.length ? (
                visible.map((row) => (
                  <a
                    key={row.id}
                    className={`task-row ${selected === row.id ? "selected" : ""}`}
                    href={`/app/dashboard?work=${encodeURIComponent(row.id)}`}
                    aria-current={selected === row.id ? "page" : undefined}
                    onClick={(event) => {
                      event.preventDefault();
                      select(row.id);
                    }}
                  >
                    <strong>{row.title}</strong>
                    <span className="work-row-meta">
                      <Badge
                        value={
                          ["open", "waiting"].includes(row.status) && row.pendingInputs > 0
                            ? "queued"
                            : row.status === "waiting"
                              ? "ready_to_continue"
                              : row.status
                        }
                      />
                      <small>{row.resource.provider === "manual" ? "Manual" : "Linear"}</small>
                    </span>
                  </a>
                ))
              ) : (
                <Empty
                  title={search ? "No results" : "No Works"}
                  description={
                    search
                      ? "Try a different title or identifier."
                      : "Start from a request or a Linear issue."
                  }
                />
              )}
            </div>
          </Panel>
        </aside>
        <section className="work-content" aria-label="Selected Work">
          {!selected ? (
            <Panel title="What do you want to achieve?">
              <details className="work-setup">
                <summary>How a Work runs</summary>
                <ol className="helper">
                  <li>
                    The agent turns your request into requirements: what must be true at the end.
                  </li>
                  <li>
                    It proposes a plan of Tasks. By default you approve the plan before anything
                    runs.
                  </li>
                  <li>
                    Tasks run in their own folders, in parallel where they do not depend on each
                    other.
                  </li>
                  <li>
                    Each Task is checked, then its work is merged and published as a pull request.
                  </li>
                  <li>Review comments on the pull request come back as correction Tasks.</li>
                </ol>
                <p className="helper">
                  Open a Work to see its requirements, plan and Tasks and to approve, edit or retry
                  each step. Which steps wait for you is set per Profile, under Profiles.
                </p>
              </details>
              <form
                className="stack"
                onSubmit={(event) => {
                  event.preventDefault();
                  void run(async () => {
                    const work = await api<Work>("/work", {
                      method: "POST",
                      body: JSON.stringify({
                        prompt,
                        agentId,
                        environmentId,
                        ...(profileId ? { profileId } : {}),
                        ...(chosenWorkspace ? { workspaceId: chosenWorkspace.id } : {}),
                        repositoryHints: hints
                          .split(",")
                          .map((item) => item.trim())
                          .filter(Boolean),
                        idempotencyKey: creationKey.current,
                      }),
                    });
                    creationKey.current = crypto.randomUUID();
                    setPrompt("");
                    select(work.id);
                  });
                }}
              >
                <label htmlFor="work-request">
                  Request
                  <textarea
                    id="work-request"
                    required
                    rows={6}
                    maxLength={100000}
                    value={prompt}
                    onChange={(event) => {
                      setPrompt(event.target.value);
                      creationKey.current = crypto.randomUUID();
                    }}
                    placeholder="Example: analyze vulnerable dependencies and propose updates. Open separate PRs per service and link the results to Linear."
                  />
                </label>
                <p className="helper">
                  Describe the goal and the success criteria. You can ask for analysis, changes, PRs
                  or Linear updates in the same conversation.
                </p>
                <div className="form-grid">
                  <label>
                    Profile
                    <select
                      value={profileId}
                      onChange={(event) => {
                        const next = catalog?.profiles.find(
                          (entry) => entry.id === event.target.value,
                        );
                        setProfile(event.target.value);
                        if (next) {
                          setAgent(next.coordinator);
                          setEnvironment(next.defaultEnvironment);
                          setWorkspace("");
                        }
                        creationKey.current = crypto.randomUUID();
                      }}
                    >
                      <option value="">None: one agent, default approvals</option>
                      {catalog?.profiles.map((profile) => (
                        <option key={profile.id} value={profile.id}>
                          {profile.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Agent
                    <select
                      required
                      value={agentId}
                      onChange={(event) => {
                        setAgent(event.target.value);
                        creationKey.current = crypto.randomUUID();
                      }}
                    >
                      <option value="">Select…</option>
                      {catalog?.agents.map((agent) => (
                        <option key={agent.id} value={agent.id} disabled={agent.enabled === false}>
                          {agent.name ?? agent.id}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Environment
                    <select
                      required
                      value={environmentId}
                      onChange={(event) => {
                        setEnvironment(event.target.value);
                        setWorkspace("");
                        creationKey.current = crypto.randomUUID();
                      }}
                    >
                      <option value="">Select…</option>
                      {catalog?.environments.map((environment) => (
                        <option key={environment.id} value={environment.id}>
                          {environment.id} · {environment.backend}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <p className="helper">
                  A Profile sets how the Work is run (approvals, parallel Tasks, budget) and
                  preselects the agent and environment below. Create Profiles under{" "}
                  <a href="/app/profiles">Profiles</a>.
                </p>
                <details className="work-setup">
                  <summary>Repositories and file space · optional</summary>
                  <div className="stack compact">
                    <label>
                      Reference repositories
                      <input
                        value={hints}
                        onChange={(event) => {
                          setHints(event.target.value);
                          creationKey.current = crypto.randomUUID();
                        }}
                        placeholder="owner/backend, owner/frontend"
                      />
                    </label>
                    <p className="helper">
                      Hints separated by commas. The agent can search for and add zero, one or more
                      repositories during the Work.
                    </p>
                    {workspaces.length > 1 && (
                      <label>
                        File space
                        <select
                          value={chosenWorkspace?.id ?? ""}
                          onChange={(event) => {
                            setWorkspace(event.target.value);
                            creationKey.current = crypto.randomUUID();
                          }}
                        >
                          {workspaces.map((workspace) => (
                            <option key={workspace.id} value={workspace.id}>
                              {workspace.id}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <p className="helper">
                      {chosenWorkspace
                        ? `Folder: ${chosenWorkspace.id}. An isolated folder is created automatically for this work.`
                        : "No file space compatible with the environment. Configure one under Work Files."}{" "}
                      Files and repositories remain available between turns.
                    </p>
                  </div>
                </details>
                <div className="actions-row">
                  <button
                    className="button button-primary"
                    disabled={busy || !catalog || !chosenWorkspace || !agentId || !environmentId}
                  >
                    {busy ? "Creating…" : "Start Work"}
                  </button>
                  {!enabled && (
                    <small className="helper">
                      The request will stay queued while the engine is paused.
                    </small>
                  )}
                </div>
              </form>
            </Panel>
          ) : !detail ? (
            <Notice>Loading Work…</Notice>
          ) : (
            <WorkDetailView
              key={detail.work.id}
              detail={detail}
              busy={busy}
              enabled={enabled}
              onSend={(prompt, key) =>
                run(async () => {
                  await api(`/work/${encodeURIComponent(detail.work.id)}/turns`, {
                    method: "POST",
                    body: JSON.stringify({ prompt, idempotencyKey: key }),
                  });
                })
              }
              onCommand={(command) =>
                run(async () => {
                  await api(
                    `/orchestration/works/${encodeURIComponent(detail.work.id)}/${command}`,
                    { method: "POST", body: "{}" },
                  );
                })
              }
              onRecover={(item) =>
                run(async () => {
                  if (item.kind === "retry_work")
                    await api(`/orchestration/works/${encodeURIComponent(detail.work.id)}/retry`, {
                      method: "POST",
                      body: "{}",
                    });
                  else if (item.kind === "reconcile")
                    await api(`/work/${encodeURIComponent(detail.work.id)}/reconcile`, {
                      method: "POST",
                      body: "{}",
                    });
                  else if (item.kind === "retry_action")
                    await api(`/orchestration/outbox/${encodeURIComponent(item.id)}/retry`, {
                      method: "POST",
                      body: "{}",
                    });
                })
              }
            />
          )}
        </section>
      </div>
    </>
  );
}
