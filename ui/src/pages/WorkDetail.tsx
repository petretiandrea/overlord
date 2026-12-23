import { useState, type ReactNode } from "react";
import type {
  Work,
  WorkInput,
  ScheduledExecution,
  OutboxRecord,
  WorkspaceInstance,
  RecoveryItem,
} from "@overlord/core/domain";
import { api } from "../api";
import { Badge, Empty, Panel, Notice } from "../components";
import { WorkProgress } from "./WorkProgress";
import { WorkTasks } from "./WorkTasks";

export type WorkDetail = {
  work: Work;
  inputs: WorkInput[];
  executions: ScheduledExecution[];
  outbox: OutboxRecord[];
  workspace?: WorkspaceInstance | null;
  recovery?: RecoveryItem[];
};
const time = (value?: string | null) =>
  value
    ? new Date(value).toLocaleString("en-US", {
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";
const safeUrl = (value?: string) => {
  try {
    const url = new URL(value ?? "");
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
};
function textParts(text: string): ReactNode[] {
  return text
    .split(/(\[[^\]\n]+\]\([^\s)]+\)|`[^`\n]+`|https?:\/\/[^\s<>()]+)/g)
    .map((part, index) => {
      if (part.startsWith("`") && part.endsWith("`"))
        return <code key={index}>{part.slice(1, -1)}</code>;
      const markdown = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
      const url = safeUrl(markdown?.[2] ?? part);
      return url ? (
        <a key={index} href={url} target="_blank" rel="noreferrer">
          {markdown?.[1] ?? part}
        </a>
      ) : markdown ? (
        markdown[1]
      ) : (
        part
      );
    });
}
function Message({ text }: { text: string }) {
  return (
    <div className="work-message-text">
      {text.split(/(```[\s\S]*?```)/g).map((part, index) =>
        part.startsWith("```") ? (
          <pre key={index}>
            <code>{part.slice(3, -3).replace(/^[^\n]*\n/, "")}</code>
          </pre>
        ) : (
          <span key={index}>{textParts(part)}</span>
        ),
      )}
    </div>
  );
}
export function workState(detail: WorkDetail): {
  label: string;
  description: string;
  tone: string;
} {
  const last = detail.executions.at(-1),
    status = detail.work.status;
  if (status === "completed")
    return {
      label: "Work closed",
      description: "Files and conversation are kept. Send a new message to resume the Work.",
      tone: "completed",
    };
  if (status === "canceled")
    return {
      label: "Work stopped",
      description: "Files are kept. Send a new message to resume the Work.",
      tone: "canceled",
    };
  if (["failed", "needs_attention"].includes(status))
    return {
      label: "Needs attention",
      description: last?.error ?? "Check the conversation and failed actions before retrying.",
      tone: "failed",
    };
  if (last?.status === "provisioning")
    return {
      label: "Preparing environment",
      description: "Preparing tools and file space for the agent.",
      tone: "provisioning",
    };
  if (last?.status === "running")
    return {
      label: "Agent working",
      description:
        (last.activity?.tool
          ? `${last.activity.tool.label}: ${last.activity.tool.status === "running" ? "in progress" : "completed"}. Last activity ${time(last.activity.updatedAt)}.`
          : undefined) ??
        detail.work.plan?.steps.find((step) => step.status === "in_progress")?.title ??
        "Execution in progress. You can add context: the message will be processed in the next turn.",
      tone: "running",
    };
  if (
    detail.outbox.some(
      (item) =>
        item.action.executionId === last?.id && ["pending", "sending"].includes(item.status),
    )
  )
    return {
      label: "Sending results",
      description: "Work done; finishing publications and related updates.",
      tone: "running",
    };
  if ((detail.inputs.at(-1)?.sequence ?? 0) > (last?.inputWatermark ?? 0))
    return {
      label: "Queued",
      description: "New message recorded. It will be processed in the next turn.",
      tone: "queued",
    };
  if (last?.status === "succeeded")
    return {
      label: "Response available",
      description: "Read the result and checks. You can ask for changes in the same conversation.",
      tone: "succeeded",
    };
  if (last?.status === "queued" || status === "open" || status === "waiting")
    return {
      label: "Queued",
      description: "Request recorded. The agent will start as soon as a slot is available.",
      tone: "queued",
    };
  return {
    label: "Needs attention",
    description: last?.error ?? "Check the outcome of the last turn before continuing.",
    tone: "failed",
  };
}
const actionLabels: Record<string, string> = {
  "pull_request.ensure": "Pull request",
  "resource.link": "Linear link",
  "resource.update": "Issue updated",
  "resource.comment": "Message sent",
};

type Diff = {
  checkoutId: string;
  repository: string;
  branch: string;
  diff: string;
  truncated: boolean;
};
function ChangesPanel({ workId, running }: { workId: string; running: boolean }) {
  const [diffs, setDiffs] = useState<Diff[]>();
  const [error, setError] = useState("");
  if (!running) return null;
  return (
    <Panel title="Changes in progress (read-only)">
      <button
        onClick={() =>
          void api<{ diffs: Diff[] }>(`/work/${encodeURIComponent(workId)}/diff`)
            .then((value) => {
              setDiffs(value.diffs);
              setError("");
            })
            .catch((reason: unknown) => setError(String(reason)))
        }
      >
        Refresh changes
      </button>
      {error && <p className="helper">{error}</p>}
      {diffs?.map((entry) => (
        <div key={entry.checkoutId}>
          <strong>{entry.repository}</strong> <code>{entry.branch}</code>
          <pre className="diff">{entry.diff || "No changes"}</pre>
          {entry.truncated && <p className="helper">Output truncated.</p>}
        </div>
      ))}
    </Panel>
  );
}

export function WorkDetailView({
  detail,
  busy,
  enabled,
  onSend,
  onCommand,
  onRecover,
  onDecide,
}: {
  detail: WorkDetail;
  busy: boolean;
  enabled: boolean;
  onSend: (text: string, key: string) => Promise<boolean>;
  onCommand: (command: string) => Promise<boolean>;
  onRecover: (item: RecoveryItem) => Promise<boolean>;
  onDecide: (decision: "approve" | "reject", note: string) => Promise<boolean>;
}) {
  const [reply, setReply] = useState("");
  const [approvalNote, setApprovalNote] = useState("");
  const [messageKey, setMessageKey] = useState(() => crypto.randomUUID());
  const state = workState(detail),
    closed = ["completed", "canceled"].includes(detail.work.status);
  const active = detail.executions.some((item) =>
    ["queued", "provisioning", "running"].includes(item.status),
  );
  const attention = ["failed", "needs_attention"].includes(detail.work.status);
  const confirmed = detail.outbox.filter((item) => item.status === "succeeded");
  const links = [
    ...new Map(
      confirmed.flatMap((item) => {
        const url = safeUrl(
          item.receipt?.url ??
            (item.action.kind === "resource.link" ? item.action.attributes.url : undefined),
        );
        return url
          ? [
              [
                url,
                {
                  url,
                  label:
                    item.action.kind === "pull_request.ensure"
                      ? "Open pull request"
                      : (item.action.attributes.title ?? "Open link"),
                },
              ] as const,
            ]
          : [];
      }),
    ).values(),
  ];
  const checks = [
    ...new Map((detail.work.verifications ?? []).map((check) => [check.command, check])).values(),
  ];
  const steps = detail.work.plan?.steps ?? [];
  const completed = steps.filter((step) => step.status === "completed").length;
  return (
    <>
      <section className={`work-state work-state-${state.tone}`} aria-live="polite">
        <span className="work-state-dot" />
        <div>
          <strong>{state.label}</strong>
          <p>{state.description}</p>
        </div>
      </section>
      <WorkProgress detail={detail} />
      <WorkTasks
        workId={detail.work.id}
        refreshKey={`${detail.work.status}:${detail.executions.length}`}
      />
      {detail.work.approval?.status === "pending" && (
        <Panel title="Plan approval required">
          <p className="helper">
            The agent is waiting for your decision before publishing (push, PR).
          </p>
          {detail.work.approval.note && <Message text={detail.work.approval.note} />}
          {!!detail.work.plan?.steps.length && (
            <ol>
              {detail.work.plan.steps.map((step, index) => (
                <li key={index}>{step.title}</li>
              ))}
            </ol>
          )}
          <label htmlFor="approval-note">
            Note (optional)
            <textarea
              id="approval-note"
              rows={2}
              maxLength={4000}
              value={approvalNote}
              onChange={(event) => setApprovalNote(event.target.value)}
            />
          </label>
          <div className="actions-row">
            <button
              className="button button-primary"
              disabled={busy || !enabled}
              onClick={() => void onDecide("approve", approvalNote)}
            >
              Approve
            </button>
            <button
              className="button"
              disabled={busy || !enabled}
              onClick={() => void onDecide("reject", approvalNote)}
            >
              Reject
            </button>
          </div>
        </Panel>
      )}
      <div className="work-body">
        <div className="stack work-conversation">
          <Panel title="Conversation">
            <p className="helper">
              Every message continues the same Work, with context and files kept.
            </p>
            <div className="work-messages">
              {detail.inputs.map((input) => {
                const context =
                  detail.work.resource.provider === "linear"
                    ? /<user-request>\s*([\s\S]*?)\s*<\/user-request>/.exec(input.input)
                    : null;
                return (
                  <div className="work-turn" key={input.id}>
                    <article className="work-message work-message-user">
                      <header>
                        <strong>
                          {detail.work.resource.provider === "linear"
                            ? "Request from Linear"
                            : "You"}
                        </strong>
                        <time>{time(input.receivedAt)}</time>
                      </header>
                      <Message text={context?.[1] ?? input.input} />
                      {context && (
                        <details>
                          <summary>Context received from Linear</summary>
                          <Message text={input.input} />
                        </details>
                      )}
                    </article>
                    {detail.executions
                      .filter((execution) => execution.inputWatermark === input.sequence)
                      .map((execution) => (
                        <article className="work-message work-message-agent" key={execution.id}>
                          <header>
                            <strong>{detail.work.route.agent.name ?? "Agent"}</strong>
                            <time>{time(execution.finishedAt ?? execution.createdAt)}</time>
                            <Badge value={execution.status} />
                          </header>
                          {execution.activity?.messages
                            .filter((message) => message.text !== execution.output)
                            .map((message) => (
                              <div className="work-progress" key={message.id}>
                                <small className="helper">Update · {time(message.at)}</small>
                                <Message text={message.text} />
                              </div>
                            ))}
                          {execution.output ? (
                            <Message text={execution.output} />
                          ) : execution.error ? (
                            <Notice tone="error">{execution.error}</Notice>
                          ) : (
                            <p className="helper">
                              {execution.status === "running"
                                ? "The agent is processing the request."
                                : execution.status === "provisioning"
                                  ? "Preparing the environment."
                                  : execution.status === "queued"
                                    ? "Request queued."
                                    : "Turn ended without a response."}
                            </p>
                          )}
                        </article>
                      ))}
                  </div>
                );
              })}
            </div>
            {(closed || attention) && (
              <Notice>
                A new message resumes this Work, keeping files and context. You can describe
                corrections before the next attempt.
              </Notice>
            )}
            {
              <form
                className="work-composer stack compact"
                onSubmit={(event) => {
                  event.preventDefault();
                  void onSend(reply, messageKey).then((sent) => {
                    if (sent) {
                      setReply("");
                      setMessageKey(crypto.randomUUID());
                    }
                  });
                }}
              >
                <label htmlFor="work-reply">
                  Continue conversation
                  <textarea
                    id="work-reply"
                    required
                    maxLength={100000}
                    rows={3}
                    value={reply}
                    onChange={(event) => {
                      setReply(event.target.value);
                      setMessageKey(crypto.randomUUID());
                    }}
                    placeholder="Add context, request a change or suggest the next step"
                  />
                </label>
                <div className="actions-row">
                  <button className="button button-primary" disabled={busy || !reply.trim()}>
                    {busy
                      ? "Sending…"
                      : active
                        ? "Queue message"
                        : closed || attention
                          ? "Resume and send"
                          : "Send message"}
                  </button>
                  {active && (
                    <span className="helper">It will be processed after the current turn.</span>
                  )}
                </div>
              </form>
            }
          </Panel>
          <details className="work-controls">
            <summary>Manage Work</summary>
            {!!detail.recovery?.length && (
              <div className="stack" aria-label="Recovery">
                {detail.recovery.map((item) => (
                  <div className="work-action-row" key={item.kind + ("id" in item ? item.id : "")}>
                    <span>
                      <strong>{item.label}</strong>
                      <br />
                      <small>{item.detail}</small>
                    </span>
                    {item.kind !== "checkout_incomplete" && (
                      <button
                        className="button"
                        disabled={busy || !enabled}
                        onClick={() => void onRecover(item)}
                      >
                        Run
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
            <div className="actions-row">
              {closed && (
                <button
                  className="button"
                  disabled={busy || !enabled}
                  onClick={() => void onCommand("retry")}
                >
                  Reopen Work
                </button>
              )}
              {attention && !active && (
                <button
                  className="button"
                  disabled={busy || !enabled}
                  onClick={() => void onCommand("retry")}
                >
                  Retry request
                </button>
              )}
              {!closed && (
                <>
                  <button
                    className="button"
                    disabled={busy || !enabled}
                    onClick={() => void onCommand("close")}
                  >
                    Close Work
                  </button>
                  {active && (
                    <button
                      className="button"
                      disabled={busy || !enabled}
                      onClick={() => void onCommand("cancel")}
                    >
                      Stop execution
                    </button>
                  )}
                </>
              )}
            </div>
            <p className="helper">Closing and stopping keep files. Reopening keeps context.</p>
          </details>
          <details className="work-technical">
            <summary>Technical details</summary>
            <dl>
              <dt>Agent</dt>
              <dd>
                {detail.work.route.agent.name ?? detail.work.route.agent.id} · version{" "}
                {detail.work.route.agent.version}
              </dd>
              <dt>Environment</dt>
              <dd>{detail.work.route.environment.id}</dd>
              <dt>File space</dt>
              <dd>{detail.work.route.workspace.id}</dd>
              <dt>Work ID</dt>
              <dd>
                <code>{detail.work.id}</code>
              </dd>
            </dl>
            {detail.workspace?.repositories?.map((repository) => (
              <div key={repository.id}>
                <strong>{repository.fullName}</strong>
                <p>
                  Branch: <code>{repository.branch}</code>
                </p>
                <p>
                  Path: <code>/workspace/{repository.directory}</code>
                </p>
              </div>
            ))}
            {detail.outbox.map((item) => (
              <div className="work-action-row" key={item.action.id}>
                <span>{actionLabels[item.action.kind] ?? item.action.kind}</span>
                <Badge value={item.status} />
                {item.error && <Notice tone="error">{item.error}</Notice>}
              </div>
            ))}
          </details>
        </div>
        <aside className="stack work-context" aria-label="Plan, checks and results">
          <Panel
            title="Plan"
            action={
              steps.length ? (
                <small>
                  {completed}/{steps.length}
                </small>
              ) : undefined
            }
          >
            {steps.length ? (
              <>
                <ol className="work-plan">
                  {steps.map((step, index) => (
                    <li key={index} className={`work-plan-${step.status}`}>
                      <span className="work-step-icon" aria-hidden="true">
                        {step.status === "completed" ? "✓" : index + 1}
                      </span>
                      <div>
                        <strong>{step.title}</strong>
                        <small>
                          {step.status === "completed"
                            ? "Completed"
                            : step.status === "in_progress"
                              ? "In progress"
                              : "To do"}
                        </small>
                      </div>
                    </li>
                  ))}
                </ol>
                {detail.work.plan?.explanation && (
                  <p className="helper">{detail.work.plan.explanation}</p>
                )}
                <small className="helper">Updated {time(detail.work.plan?.updatedAt)}</small>
              </>
            ) : (
              <p className="helper">
                No plan recorded. For multi-step tasks, the agent can keep it here and update it
                during the Work.
              </p>
            )}
          </Panel>
          <ChangesPanel workId={detail.work.id} running={detail.work.status === "in_progress"} />
          <Panel title="Checks">
            {checks.length ? (
              <div className="stack compact">
                {checks.map((check) => (
                  <article className="work-check" key={check.id}>
                    <Badge value={check.status} />
                    <code>{check.command}</code>
                    <p>{check.summary}</p>
                    <time>{time(check.recordedAt)}</time>
                  </article>
                ))}
              </div>
            ) : (
              <p className="helper">
                No checks recorded. Checks and their outcomes appear here; their absence does not
                mean they passed.
              </p>
            )}
          </Panel>
          <Panel title="Results">
            {links.map((link) => (
              <a
                className="work-result-link"
                key={link.url}
                href={link.url}
                target="_blank"
                rel="noreferrer"
              >
                {link.label}
                <span aria-hidden="true">↗</span>
              </a>
            ))}
            {detail.workspace?.repositories?.map((repository) => (
              <article className="work-repository" key={repository.id}>
                <strong>{repository.fullName}</strong>
                <small>
                  {repository.publishedHead ? "Published commit" : "Files in the workspace"}
                </small>
                {repository.publishedHead && <code>{repository.publishedHead.slice(0, 8)}</code>}
              </article>
            ))}
            {!links.length && !detail.workspace?.repositories?.length && (
              <Empty
                title="No artifacts yet"
                description="Prepared repositories, published commits and confirmed PRs will appear here. Replies stay in the conversation."
              />
            )}
          </Panel>
        </aside>
      </div>
    </>
  );
}
