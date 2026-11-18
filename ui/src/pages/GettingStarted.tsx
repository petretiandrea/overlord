import { useEffect, useState } from "react";
import { CheckCircle2, Circle } from "lucide-react";
import type { OrchestrationConfig } from "@overlord/core/domain";
import { api } from "../api";
import { Panel } from "../components";

interface Step {
  done: boolean;
  title: string;
  detail: string;
  href: string;
  action: string;
}
const dismissedKey = "overlord-getting-started-dismissed";

/** What is still missing before the first Work can run, in the order a new user needs it. */
export function GettingStarted() {
  const [steps, setSteps] = useState<Step[]>();
  const [dismissed, setDismissed] = useState(localStorage.getItem(dismissedKey) === "1");
  useEffect(() => {
    if (dismissed) return;
    const safe = <T,>(request: Promise<T>, fallback: T) => request.catch(() => fallback);
    void Promise.all([
      safe(api<{ codex: boolean }>("/setup/status"), { codex: false }),
      safe(api<{ configured: boolean }>("/setup/claude"), { configured: false }),
      safe(api<{ configured: boolean }>("/github/app/status"), { configured: false }),
      safe(api<{ configuration: OrchestrationConfig }>("/orchestration/configuration"), undefined),
    ]).then(([codex, claude, github, config]) =>
      setSteps([
        {
          done: codex.codex || claude.configured,
          title: "Collega un motore per gli agenti",
          detail: "Codex (abbonamento ChatGPT) o Claude Code (abbonamento Claude o chiave API).",
          href: "/app/integrations",
          action: "Apri Connessioni",
        },
        {
          done: github.configured,
          title: "Collega GitHub",
          detail:
            "Serve se l'agente deve leggere o modificare codice. Senza, lavora solo su cartelle vuote.",
          href: "/app/integrations",
          action: "Apri Connessioni",
        },
        {
          done: (config?.configuration.environments.length ?? 0) > 0,
          title: "Controlla l'ambiente",
          detail:
            "È la macchina isolata in cui lavora l'agente. Ne esiste uno di base: verifica che abbia gli strumenti del tuo progetto.",
          href: "/app/environments",
          action: "Apri Ambienti",
        },
      ]),
    );
  }, [dismissed]);
  if (dismissed || !steps || steps.every((step) => step.done)) return null;
  return (
    <Panel
      title="Per iniziare"
      action={
        <button
          className="text-button"
          onClick={() => {
            localStorage.setItem(dismissedKey, "1");
            setDismissed(true);
          }}
        >
          Nascondi
        </button>
      }
    >
      <p className="panel-description">
        Prima di avviare il primo lavoro mancano ancora alcune cose. La configurazione guidata le
        sistema in quattro passi e finisce con un lavoro di prova.{" "}
        <a className="button button-primary" href="/app/setup">
          Avvia la configurazione guidata
        </a>
      </p>
      {steps.map((step) => (
        <p className="status-row" key={step.title}>
          {step.done ? <CheckCircle2 size={16} /> : <Circle size={16} />}{" "}
          <span>
            <strong>{step.title}</strong>
            {step.done ? " · fatto" : ` — ${step.detail} `}
            {!step.done && <a href={step.href}>{step.action}</a>}
          </span>
        </p>
      ))}
    </Panel>
  );
}
