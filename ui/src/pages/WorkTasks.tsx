import { useEffect, useState } from "react";
import type { ApprovalEvent, Requirement, TaskPlan } from "@overlord/core/domain";
import { api } from "../api";
import { Badge, Notice, Panel } from "../components";
import { TaskGraph } from "./TaskGraph";

interface PlanView {
  plan: TaskPlan;
  requirements: Requirement[];
  mode: "auto" | "approve" | "off";
  decision: ApprovalEvent | null;
  awaitingDecision: boolean;
  publishDecision: ApprovalEvent | null;
  awaitingPublish: boolean;
  awaitingFeedback: { taskId: string; title: string; revision: number }[];
  requirementsRevision: number;
  requirementsDecision: ApprovalEvent | null;
  awaitingRequirements: boolean;
}

/** The Tasks of a Work and its requirements; the owner approves or rejects the current plan revision here. */
export function WorkTasks({
  workId,
  refreshKey,
  durations,
}: {
  workId: string;
  refreshKey: unknown;
  durations?: ReadonlyMap<string, string>;
}) {
  const [view, setView] = useState<PlanView>();
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<{ id: string; text: string }>();
  async function load() {
    setView(await api<PlanView>(`/work/${encodeURIComponent(workId)}/plan`));
  }
  useEffect(() => {
    void load().catch((reason: unknown) => setError(String(reason)));
  }, [workId, refreshKey]);
  async function decide(
    decision: "approve" | "reject",
    step: "plan" | "requirements" | "publish" | "feedback" = "plan",
    task?: PlanView["awaitingFeedback"][number],
  ) {
    if (!view) return;
    setBusy(true);
    setError("");
    try {
      await api(`/work/${encodeURIComponent(workId)}/decisions`, {
        method: "POST",
        body: JSON.stringify({
          step,
          decision,
          ...(step === "plan" && { revision: view.plan.revision }),
          ...(step === "requirements" && { revision: view.requirementsRevision }),
          ...(task && { target: task.taskId, revision: task.revision }),
          ...(note.trim() && { note: note.trim() }),
        }),
      });
      setNote("");
      await load();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }
  async function retry(taskId: string) {
    setBusy(true);
    setError("");
    try {
      await api(`/work/${encodeURIComponent(workId)}/tasks/${encodeURIComponent(taskId)}/retry`, {
        method: "POST",
        body: "{}",
      });
      await load();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }
  async function change(id: string, update: { text?: string; status?: Requirement["status"] }) {
    setBusy(true);
    setError("");
    try {
      await api(`/work/${encodeURIComponent(workId)}/requirements/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify(update),
      });
      setEditing(undefined);
      await load();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }
  if (!view || (!view.plan.tasks.length && !view.requirements.length && !view.awaitingPublish))
    return error ? <Notice tone="error">{error}</Notice> : null;
  return (
    <Panel title="Tasks and requirements">
      {error && <Notice tone="error">{error}</Notice>}
      {view.awaitingRequirements && (
        <>
          <Notice tone="ask">
            The requirements wait for your decision before any Task starts. Changing one asks again.
          </Notice>
          <div className="actions-row">
            <button
              className="button"
              disabled={busy}
              onClick={() => void decide("approve", "requirements")}
            >
              Approve requirements
            </button>
            <button
              className="button"
              disabled={busy}
              onClick={() => void decide("reject", "requirements")}
            >
              Reject requirements
            </button>
          </div>
        </>
      )}
      {view.requirementsDecision?.type === "approval.rejected" && (
        <Notice tone="error">
          The requirements were rejected
          {view.requirementsDecision.note ? `: ${view.requirementsDecision.note}` : "."}
        </Notice>
      )}
      {view.awaitingDecision && (
        <>
          <Notice tone="ask">
            The plan (revision {view.plan.revision}) waits for your decision. Editing it asks again.
          </Notice>
          <label htmlFor="plan-note">
            Note (optional)
            <textarea
              id="plan-note"
              value={note}
              onChange={(event) => setNote(event.target.value)}
            />
          </label>
          <div className="actions-row">
            <button className="button" disabled={busy} onClick={() => void decide("approve")}>
              Approve plan
            </button>
            <button className="button" disabled={busy} onClick={() => void decide("reject")}>
              Reject plan
            </button>
          </div>
        </>
      )}
      {view.awaitingPublish && (
        <>
          <Notice tone="ask">
            Publishing (push, pull request, GitHub credentials) waits for your decision. You can
            decide ahead of time.
          </Notice>
          <div className="actions-row">
            <button
              className="button"
              disabled={busy}
              onClick={() => void decide("approve", "publish")}
            >
              Approve publishing
            </button>
            <button
              className="button"
              disabled={busy}
              onClick={() => void decide("reject", "publish")}
            >
              Reject publishing
            </button>
          </div>
        </>
      )}
      {view.awaitingFeedback.map((task) => (
        <div key={task.taskId}>
          <Notice tone="ask">
            Feedback on the pull request waits for your decision: {task.title}.
          </Notice>
          <div className="actions-row">
            <button
              className="button"
              disabled={busy}
              onClick={() => void decide("approve", "feedback", task)}
            >
              Approve
            </button>
            <button
              className="button"
              disabled={busy}
              onClick={() => void decide("reject", "feedback", task)}
            >
              Skip
            </button>
          </div>
        </div>
      ))}
      {view.publishDecision?.type === "approval.rejected" && (
        <Notice tone="error">
          Publishing was rejected
          {view.publishDecision.note ? `: ${view.publishDecision.note}` : "."}
        </Notice>
      )}
      {view.decision?.type === "approval.rejected" && (
        <Notice tone="error">
          This revision was rejected{view.decision.note ? `: ${view.decision.note}` : "."}
        </Notice>
      )}
      {view.mode === "off" && <Notice>The plan step is off: no Task runs for this Work.</Notice>}
      {view.plan.tasks.length > 0 && (
        <>
          <p className="helper">Each Task waits for the ones on its left.</p>
          <TaskGraph
            tasks={view.plan.tasks}
            durations={durations}
            busy={busy}
            onRetry={(id) => void retry(id)}
          />
          {view.plan.tasks.some((task) => task.outcome) && (
            <ul className="task-outcomes">
              {view.plan.tasks
                .filter((task) => task.outcome)
                .map((task) => (
                  <li key={task.id}>
                    <strong>{task.title}</strong>: {task.outcome}
                  </li>
                ))}
            </ul>
          )}
        </>
      )}
      {view.requirements.length > 0 && (
        <ul>
          {view.requirements.map((requirement) => (
            <li key={requirement.id}>
              {editing?.id === requirement.id ? (
                <>
                  <textarea
                    aria-label="Requirement"
                    value={editing.text}
                    onChange={(event) =>
                      setEditing({ id: requirement.id, text: event.target.value })
                    }
                  />
                  <div className="actions-row">
                    <button
                      className="button"
                      disabled={busy || !editing.text.trim()}
                      onClick={() => void change(requirement.id, { text: editing.text })}
                    >
                      Save
                    </button>
                    <button className="button" onClick={() => setEditing(undefined)}>
                      Cancel
                    </button>
                  </div>
                </>
              ) : (
                <>
                  {requirement.text} <Badge value={requirement.status} />{" "}
                  <button
                    className="button"
                    disabled={busy}
                    onClick={() => setEditing({ id: requirement.id, text: requirement.text })}
                  >
                    Edit
                  </button>{" "}
                  {requirement.status === "open" ? (
                    <>
                      <button
                        className="button"
                        disabled={busy}
                        onClick={() => void change(requirement.id, { status: "done" })}
                      >
                        Mark done
                      </button>{" "}
                      <button
                        className="button"
                        disabled={busy}
                        onClick={() => void change(requirement.id, { status: "waived" })}
                      >
                        Waive
                      </button>
                    </>
                  ) : (
                    <button
                      className="button"
                      disabled={busy}
                      onClick={() => void change(requirement.id, { status: "open" })}
                    >
                      Reopen
                    </button>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
