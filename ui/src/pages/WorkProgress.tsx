import { CheckCircle2, Circle, Loader2, XCircle } from "lucide-react";
import type { WorkDetail } from "./WorkDetail";

export type StepState = "done" | "current" | "todo" | "failed";
export interface ProgressStep {
  id: string;
  label: string;
  state: StepState;
}
export interface NextAction {
  /** Who has to move: the person, or nobody (Overlord and the agent are working). */
  who: "you" | "nobody";
  title: string;
  text: string;
}

const active = ["queued", "provisioning", "running"];

/**
 * The path of one Work in plain steps, plus what is needed from the person right now.
 * Pure on purpose: the console only renders it.
 */
export function workProgress(detail: WorkDetail): { steps: ProgressStep[]; next: NextAction } {
  const { work, executions, outbox } = detail;
  const last = executions.at(-1);
  const failed = ["failed", "needs_attention"].includes(work.status);
  const closed = ["completed", "canceled"].includes(work.status);
  const pendingApproval = work.approval?.status === "pending";
  const started = executions.some((item) => !["queued", "provisioning"].includes(item.status));
  const provisioning = last?.status === "provisioning";
  const running = last?.status === "running";
  const delivering = outbox.some((item) => ["pending", "sending"].includes(item.status));
  const deliveryFailed = outbox.some((item) => ["failed", "needs_attention"].includes(item.status));
  const ran = executions.some((item) => item.status === "succeeded");
  const checks = work.verifications ?? [];

  const steps: ProgressStep[] = [
    { id: "request", label: "Richiesta ricevuta", state: "done" },
    {
      id: "environment",
      label: "Ambiente pronto",
      state: started ? "done" : failed && !started ? "failed" : provisioning ? "current" : "todo",
    },
    ...(work.approval
      ? [
          {
            id: "approval",
            label: "Piano approvato",
            state:
              work.approval.status === "approved"
                ? ("done" as const)
                : work.approval.status === "rejected"
                  ? ("failed" as const)
                  : ("current" as const),
          },
        ]
      : []),
    {
      id: "agent",
      label: "Agente al lavoro",
      state: running ? "current" : ran || closed ? "done" : failed && started ? "failed" : "todo",
    },
    ...(checks.length
      ? [
          {
            id: "verify",
            label: "Verifiche",
            state: checks.some((check) => check.status === "failed")
              ? ("failed" as const)
              : checks.every((check) => check.status === "passed")
                ? ("done" as const)
                : ("current" as const),
          },
        ]
      : []),
    {
      id: "delivery",
      label: "Risultato consegnato",
      state: deliveryFailed
        ? "failed"
        : delivering
          ? "current"
          : ran && !active.includes(last?.status ?? "")
            ? "done"
            : "todo",
    },
  ];

  let next: NextAction;
  if (pendingApproval)
    next = {
      who: "you",
      title: "Approva o rifiuta il piano",
      text: "L'agente ha proposto un piano e aspetta la tua decisione prima di pubblicare qualcosa. Trovi il piano nel riquadro «Approvazione piano richiesta» qui sotto.",
    };
  else if (failed) {
    const error = last?.error ?? "";
    next = /blueprint|Docker environment|configuration accepts/i.test(error)
      ? {
          who: "you",
          title: "Correggi l'ambiente e avvia un nuovo lavoro",
          text: "L'ambiente scelto ha una definizione non più valida (manca il blueprint). Aprilo in Ambienti, salvalo con un blueprint e avvia un nuovo lavoro: un lavoro mantiene l'ambiente con cui è nato, quindi «Riprova» fallirebbe ancora.",
        }
      : {
          who: "you",
          title: "Leggi l'errore e riprova",
          text: `${error || "Il lavoro si è fermato."} Quando hai risolto la causa, premi «Riprova richiesta»: la richiesta e la cronologia restano salvate.`,
        };
  } else if (deliveryFailed)
    next = {
      who: "you",
      title: "Una consegna non è andata a buon fine",
      text: "Il lavoro è finito ma il risultato non è arrivato a destinazione. Nei punti di recupero trovi come ritentare senza rifare il lavoro.",
    };
  else if (closed)
    next = {
      who: "you",
      title: "Finito: controlla il risultato",
      text: "Guarda i risultati qui sotto. Per continuare scrivi un nuovo messaggio: il lavoro riparte con gli stessi file.",
    };
  else if (running)
    next = {
      who: "nobody",
      title: "Nulla da fare per ora",
      text: "L'agente sta lavorando. Puoi aggiungere contesto: sarà letto al prossimo turno.",
    };
  else if (provisioning)
    next = {
      who: "nobody",
      title: "Nulla da fare per ora",
      text: "Sto preparando l'ambiente. La prima volta può richiedere alcuni minuti (costruzione dell'immagine).",
    };
  else if (delivering)
    next = {
      who: "nobody",
      title: "Nulla da fare per ora",
      text: "Sto consegnando il risultato (commento, pull request).",
    };
  else
    next = {
      who: "nobody",
      title: "In attesa del turno",
      text: "Il lavoro è in coda e partirà appena c'è capacità libera.",
    };
  return { steps, next };
}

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

export function WorkProgress({ detail }: { detail: WorkDetail }) {
  const { steps, next } = workProgress(detail);
  return (
    <section className="work-progress" aria-label="Avanzamento del lavoro">
      <ol className="progress-steps">
        {steps.map((step) => (
          <li key={step.id} className={`progress-step progress-${step.state}`}>
            {icon(step.state)} {step.label}
          </li>
        ))}
      </ol>
      <p className={`next-action next-${next.who}`}>
        <strong>{next.who === "you" ? "Tocca a te: " : ""}</strong>
        <strong>{next.title}.</strong> {next.text}
      </p>
    </section>
  );
}
