import { useEffect, useRef, useState } from "react";
import type { BoardEntry, OrchestrationConfig, Work, WorkDetail } from "@overlord/core/domain";
import { useProviders } from "../providers";
import { api, list, stream, type BackendInfo } from "../api";
import { Notice, PageHeader, Panel, PollNotice } from "../components";
import { errorMessage, usePoll, type Poll } from "../poll";
import { Board } from "./Board";
import { WorkDetailView } from "./WorkDetail";
import { GettingStarted } from "./GettingStarted";

type Row = Work & { title: string; executions: number; pendingInputs: number };
const fromUrl = () => new URLSearchParams(location.search).get("work") ?? "";
/** Closed Works pile up: the Done column loads this many at a time. */
const DONE_PAGE = 8;
const matchesBackend = (backends: BackendInfo[], provider: string | undefined, backend: string) =>
  (provider ?? "directory") ===
  (backends.find((entry) => entry.key === backend)?.workspaceProvider ?? backend);
async function readWorks(doneCount: number) {
  const [works, closed, closedBoard, envelope, status, backends] = await Promise.all([
    list<Row>("/work?state=open"),
    list<Row>("/work?state=closed", doneCount),
    list<BoardEntry>("/board?state=closed", doneCount),
    api<{ configuration: OrchestrationConfig }>("/orchestration/configuration"),
    api<{ enabled: boolean }>("/engine/status"),
    api<BackendInfo[]>("/backends"),
  ]);
  return {
    rows: [...works.items, ...closed.items],
    done: { board: closedBoard.items, more: closed.more },
    catalog: envelope.configuration,
    enabled: status.enabled,
    backends,
  };
}

export function ActivityPage({ board }: { board: Poll<BoardEntry[]> }) {
  const providers = useProviders();
  const [doneCount, setDoneCount] = useState(DONE_PAGE);
  const [selected, setSelected] = useState(fromUrl);
  const [agentId, setAgent] = useState(""),
    [environmentId, setEnvironment] = useState(""),
    [workspaceId, setWorkspace] = useState(""),
    [profileId, setProfile] = useState("");
  const [prompt, setPrompt] = useState(""),
    [hints, setHints] = useState("");
  const [composing, setComposing] = useState(false),
    [busy, setBusy] = useState(false),
    /** Why the last action of the owner failed; reading errors belong to the polls. */
    [actionError, setActionError] = useState("");
  const creationKey = useRef(crypto.randomUUID());
  const works = usePoll("works", () => readWorks(doneCount), { intervalMs: 5000 });
  const path = `/work/${encodeURIComponent(selected)}`;
  const work = usePoll<WorkDetail>(selected || null, () => api<WorkDetail>(path), {
    intervalMs: 3000,
    // Live stream; if it drops or is blocked by a proxy, the poll takes over.
    subscribe: (next, signal) => stream<WorkDetail>(path + "/events", next, signal),
  });
  const detail = work.data;
  const loaded = works.data !== undefined;
  const rows = works.data?.rows ?? [],
    done = works.data?.done ?? { board: [], more: false },
    catalog = works.data?.catalog,
    backends = works.data?.backends ?? [],
    enabled = works.data?.enabled ?? false;
  useEffect(() => {
    if (!catalog) return;
    setAgent(
      (current) => current || catalog.agents.find((agent) => agent.enabled !== false)?.id || "",
    );
    setEnvironment(
      (current) =>
        current ||
        catalog.environments.find((environment) => environment.id === "codex-default")?.id ||
        catalog.environments[0]?.id ||
        "",
    );
  }, [catalog]);
  useEffect(() => {
    if (doneCount > DONE_PAGE) void works.refresh();
  }, [doneCount]);
  function select(id: string) {
    const url = new URL(location.href);
    if (id) url.searchParams.set("work", id);
    else url.searchParams.delete("work");
    history.pushState(null, "", url.pathname + url.search);
    setSelected(id);
    setComposing(false);
    setActionError("");
  }
  useEffect(() => {
    const pop = () => {
      setSelected(fromUrl());
      setActionError("");
    };
    addEventListener("popstate", pop);
    return () => removeEventListener("popstate", pop);
  }, []);
  async function run(action: () => Promise<void>) {
    if (busy) return false;
    setBusy(true);
    setActionError("");
    try {
      await action();
      // A failed refresh shows as stale data: the action itself did succeed.
      await Promise.all([works.refresh(), work.refresh(), board.refresh()]);
      return true;
    } catch (error) {
      setActionError(errorMessage(error));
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
  const showForm = !selected && (composing || (loaded && rows.length === 0));
  const title = selected
    ? (rows.find((row) => row.id === selected)?.title ??
      detail?.work.resource.title ??
      detail?.work.resource.display ??
      "Work")
    : showForm
      ? "New Work"
      : "Board";
  const cards = rows.map((row) => ({
    id: row.id,
    title: row.title,
    source:
      row.resource.provider === "manual"
        ? "Manual"
        : (providers.find((entry) => entry.id === row.resource.provider)?.name ??
          row.resource.provider),
    team:
      catalog?.profiles.find((profile) => profile.id === row.route.profileId)?.name ?? "No team",
  }));
  return (
    <>
      <PageHeader
        eyebrow="WORKS"
        title={title}
        description={
          selected
            ? "Conversation, plan and results of the same assignment."
            : showForm
              ? "Describe what the agent should do: it gathers context, works in an isolated environment and returns the result to you."
              : "Every Work in the column of how far it got. An amber notch marks what waits for you."
        }
        action={
          selected ? (
            <button className="button" onClick={() => select("")}>
              Back to the Board
            </button>
          ) : !showForm ? (
            <button className="button button-primary" onClick={() => setComposing(true)}>
              + New Work
            </button>
          ) : undefined
        }
      />
      {actionError && <Notice tone="error">{actionError}</Notice>}
      <PollNotice poll={works} what="the Works" />
      {!selected && <PollNotice poll={board} what="the Board" />}
      {selected && <PollNotice poll={work} what="this Work" />}
      {!selected && <GettingStarted />}
      {loaded && !enabled && (
        <Notice>
          Engine paused: requests are kept in the queue. It can be enabled in the Compose
          configuration.
        </Notice>
      )}
      <div>
        <section className="work-content" aria-label="Selected Work">
          {!selected ? (
            !loaded && !composing ? (
              works.loading && <Notice>Loading Works…</Notice>
            ) : !showForm ? (
              <Board
                cards={cards}
                board={[...(board.data ?? []), ...done.board]}
                onOpen={select}
                onMoreDone={
                  done.more ? () => setDoneCount((count) => count + DONE_PAGE) : undefined
                }
              />
            ) : (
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
                    Open a Work to see its requirements, plan and Tasks and to approve, edit or
                    retry each step. Which steps wait for you is set per Team, under Teams.
                  </p>
                </details>
                <form
                  className="stack"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void run(async () => {
                      const created = await api<Work>("/work", {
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
                      select(created.id);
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
                    Describe the goal and the success criteria. You can ask for analysis, changes,
                    PRs or Linear updates in the same conversation.
                  </p>
                  <div className="form-grid">
                    <label>
                      Team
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
                          <option
                            key={agent.id}
                            value={agent.id}
                            disabled={agent.enabled === false}
                          >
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
                    A Team sets how the Work is run (approvals, parallel Tasks, budget) and
                    preselects the agent and environment below. Create Teams under{" "}
                    <a href="/app/teams">Teams</a>.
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
                        Hints separated by commas. The agent can search for and add zero, one or
                        more repositories during the Work.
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
                    {rows.length > 0 && (
                      <button type="button" className="button" onClick={() => setComposing(false)}>
                        Cancel
                      </button>
                    )}
                    {!enabled && (
                      <small className="helper">
                        The request will stay queued while the engine is paused.
                      </small>
                    )}
                  </div>
                </form>
              </Panel>
            )
          ) : !detail ? (
            work.loading && <Notice>Loading Work…</Notice>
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
