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
    ? new Date(value).toLocaleString("it-IT", {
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
      label: "Lavoro chiuso",
      description: "File e conversazione conservati. Invia nuovo messaggio per riprendere lavoro.",
      tone: "completed",
    };
  if (status === "canceled")
    return {
      label: "Lavoro interrotto",
      description: "File conservati. Invia nuovo messaggio per riprendere lavoro.",
      tone: "canceled",
    };
  if (["failed", "needs_attention"].includes(status))
    return {
      label: "Serve intervento",
      description:
        last?.error ?? "Controlla conversazione e azioni non riuscite prima di riprovare.",
      tone: "failed",
    };
  if (last?.status === "provisioning")
    return {
      label: "Preparazione ambiente",
      description: "Sto preparando strumenti e spazio file per agente.",
      tone: "provisioning",
    };
  if (last?.status === "running")
    return {
      label: "Agente al lavoro",
      description:
        (last.activity?.tool
          ? `${last.activity.tool.label}: ${last.activity.tool.status === "running" ? "in corso" : "completato"}. Ultima attività ${time(last.activity.updatedAt)}.`
          : undefined) ??
        detail.work.plan?.steps.find((step) => step.status === "in_progress")?.title ??
        "Esecuzione in corso. Puoi aggiungere contesto: messaggio verrà elaborato nel turno successivo.",
      tone: "running",
    };
  if (
    detail.outbox.some(
      (item) =>
        item.action.executionId === last?.id && ["pending", "sending"].includes(item.status),
    )
  )
    return {
      label: "Invio risultati",
      description: "Lavoro eseguito; sto completando pubblicazioni e aggiornamenti collegati.",
      tone: "running",
    };
  if ((detail.inputs.at(-1)?.sequence ?? 0) > (last?.inputWatermark ?? 0))
    return {
      label: "In coda",
      description: "Nuovo messaggio registrato. Sarà elaborato nel prossimo turno.",
      tone: "queued",
    };
  if (last?.status === "succeeded")
    return {
      label: "Risposta disponibile",
      description:
        "Leggi risultato e verifiche. Puoi chiedere modifiche nella stessa conversazione.",
      tone: "succeeded",
    };
  if (last?.status === "queued" || status === "open" || status === "waiting")
    return {
      label: "In coda",
      description: "Richiesta registrata. Agente partirà appena disponibile uno slot.",
      tone: "queued",
    };
  return {
    label: "Serve intervento",
    description: last?.error ?? "Controlla esito ultimo turno prima di proseguire.",
    tone: "failed",
  };
}
const actionLabels: Record<string, string> = {
  "pull_request.ensure": "Pull request",
  "resource.link": "Collegamento Linear",
  "resource.update": "Issue aggiornata",
  "resource.comment": "Messaggio inviato",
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
    <Panel title="Modifiche in corso (sola lettura)">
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
        Aggiorna modifiche
      </button>
      {error && <p className="helper">{error}</p>}
      {diffs?.map((entry) => (
        <div key={entry.checkoutId}>
          <strong>{entry.repository}</strong> <code>{entry.branch}</code>
          <pre className="diff">{entry.diff || "Nessuna modifica"}</pre>
          {entry.truncated && <p className="helper">Output troncato.</p>}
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
                      ? "Apri pull request"
                      : (item.action.attributes.title ?? "Apri collegamento"),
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
      {detail.work.approval?.status === "pending" && (
        <Panel title="Approvazione piano richiesta">
          <p className="helper">
            L&apos;agente attende la tua decisione prima di pubblicare (push, PR).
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
            Nota (facoltativa)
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
              Approva
            </button>
            <button
              className="button"
              disabled={busy || !enabled}
              onClick={() => void onDecide("reject", approvalNote)}
            >
              Rifiuta
            </button>
          </div>
        </Panel>
      )}
      <div className="work-body">
        <div className="stack work-conversation">
          <Panel title="Conversazione">
            <p className="helper">
              Ogni messaggio continua stesso lavoro, con contesto e file conservati.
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
                            ? "Richiesta da Linear"
                            : "Tu"}
                        </strong>
                        <time>{time(input.receivedAt)}</time>
                      </header>
                      <Message text={context?.[1] ?? input.input} />
                      {context && (
                        <details>
                          <summary>Contesto ricevuto da Linear</summary>
                          <Message text={input.input} />
                        </details>
                      )}
                    </article>
                    {detail.executions
                      .filter((execution) => execution.inputWatermark === input.sequence)
                      .map((execution) => (
                        <article className="work-message work-message-agent" key={execution.id}>
                          <header>
                            <strong>{detail.work.route.agent.name ?? "Agente"}</strong>
                            <time>{time(execution.finishedAt ?? execution.createdAt)}</time>
                            <Badge value={execution.status} />
                          </header>
                          {execution.activity?.messages
                            .filter((message) => message.text !== execution.output)
                            .map((message) => (
                              <div className="work-progress" key={message.id}>
                                <small className="helper">Aggiornamento · {time(message.at)}</small>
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
                                ? "Agente sta elaborando richiesta."
                                : execution.status === "provisioning"
                                  ? "Preparazione ambiente in corso."
                                  : execution.status === "queued"
                                    ? "Richiesta in coda."
                                    : "Turno terminato senza risposta."}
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
                Nuovo messaggio riprende questo lavoro, mantenendo file e contesto. Puoi indicare
                correzioni prima del nuovo tentativo.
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
                  Continua conversazione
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
                    placeholder="Aggiungi contesto, chiedi modifica o indica prossimo passo"
                  />
                </label>
                <div className="actions-row">
                  <button className="button button-primary" disabled={busy || !reply.trim()}>
                    {busy
                      ? "Invio…"
                      : active
                        ? "Accoda messaggio"
                        : closed || attention
                          ? "Riprendi e invia"
                          : "Invia messaggio"}
                  </button>
                  {active && <span className="helper">Verrà elaborato dopo turno corrente.</span>}
                </div>
              </form>
            }
          </Panel>
          <details className="work-controls">
            <summary>Gestisci lavoro</summary>
            {!!detail.recovery?.length && (
              <div className="stack" aria-label="Recupero">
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
                        Esegui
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
                  Riapri lavoro
                </button>
              )}
              {attention && !active && (
                <button
                  className="button"
                  disabled={busy || !enabled}
                  onClick={() => void onCommand("retry")}
                >
                  Riprova richiesta
                </button>
              )}
              {!closed && (
                <>
                  <button
                    className="button"
                    disabled={busy || !enabled}
                    onClick={() => void onCommand("close")}
                  >
                    Chiudi lavoro
                  </button>
                  {active && (
                    <button
                      className="button"
                      disabled={busy || !enabled}
                      onClick={() => void onCommand("cancel")}
                    >
                      Interrompi esecuzione
                    </button>
                  )}
                </>
              )}
            </div>
            <p className="helper">
              Chiusura e interruzione conservano file. Riapertura mantiene contesto.
            </p>
          </details>
          <details className="work-technical">
            <summary>Dettagli tecnici</summary>
            <dl>
              <dt>Agente</dt>
              <dd>
                {detail.work.route.agent.name ?? detail.work.route.agent.id} · versione{" "}
                {detail.work.route.agent.version}
              </dd>
              <dt>Ambiente</dt>
              <dd>{detail.work.route.environment.id}</dd>
              <dt>Spazio file</dt>
              <dd>{detail.work.route.workspace.id}</dd>
              <dt>ID lavoro</dt>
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
                  Percorso: <code>/workspace/{repository.directory}</code>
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
        <aside className="stack work-context" aria-label="Piano, verifiche e risultati">
          <Panel
            title="Piano"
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
                            ? "Completato"
                            : step.status === "in_progress"
                              ? "In corso"
                              : "Da fare"}
                        </small>
                      </div>
                    </li>
                  ))}
                </ol>
                {detail.work.plan?.explanation && (
                  <p className="helper">{detail.work.plan.explanation}</p>
                )}
                <small className="helper">Aggiornato {time(detail.work.plan?.updatedAt)}</small>
              </>
            ) : (
              <p className="helper">
                Nessun piano registrato. Per attività a più passaggi, agente può mantenerlo qui e
                aggiornarlo durante lavoro.
              </p>
            )}
          </Panel>
          <ChangesPanel workId={detail.work.id} running={detail.work.status === "in_progress"} />
          <Panel title="Verifiche">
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
                Nessuna verifica registrata. Qui compaiono controlli e relativi esiti; assenza non
                indica superamento.
              </p>
            )}
          </Panel>
          <Panel title="Risultati">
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
                  {repository.publishedHead ? "Commit pubblicato" : "File nel workspace"}
                </small>
                {repository.publishedHead && <code>{repository.publishedHead.slice(0, 8)}</code>}
              </article>
            ))}
            {!links.length && !detail.workspace?.repositories?.length && (
              <Empty
                title="Nessun artefatto ancora"
                description="Repository preparati, commit pubblicati e PR confermate compariranno qui. Risposte restano nella conversazione."
              />
            )}
          </Panel>
        </aside>
      </div>
    </>
  );
}
