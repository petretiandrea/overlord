import type { StepState, WorkSituation } from "@overlord/core/domain";
import { CheckCircle2, Circle, Loader2, XCircle } from "lucide-react";

const icon = (state: StepState) =>
  state === "done" ? (
    <CheckCircle2 size={16} />
  ) : state === "current" ? (
    <Loader2 size={16} className="spin" />
  ) : state === "failed" ? (
    <XCircle size={16} />
  ) : (
    <Circle size={16} />
  );

/** The path of one Work in plain steps, plus what is needed from the person right now. */
export function WorkProgress({ situation }: { situation: WorkSituation }) {
  const { steps, next } = situation;
  return (
    <section className="work-progress" aria-label="Work progress">
      <ol className="progress-steps">
        {steps.map((step) => (
          <li key={step.id} className={`progress-step progress-${step.state}`}>
            {icon(step.state)} {step.label}
          </li>
        ))}
      </ol>
      <p className={`next-action next-${next.who}`}>
        <strong>{next.who === "you" ? "Your turn: " : ""}</strong>
        <strong>{next.title}.</strong> {next.text}
      </p>
    </section>
  );
}
