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
          title: "Connect an engine for the agents",
          detail: "Codex (ChatGPT subscription) or Claude Code (Claude subscription or API key).",
          href: "/app/integrations",
          action: "Open Connections",
        },
        {
          done: github.configured,
          title: "Connect GitHub",
          detail:
            "Needed if the agent has to read or change code. Without it, the agent only works in empty folders.",
          href: "/app/integrations",
          action: "Open Connections",
        },
        {
          done: (config?.configuration.environments.length ?? 0) > 0,
          title: "Check the environment",
          detail:
            "This is the isolated machine the agent works in. A default one exists: check that it has your project's tools.",
          href: "/app/settings?tab=environments",
          action: "Open Environments",
        },
        {
          done: (config?.configuration.profiles.length ?? 0) > 0,
          title: "Create a Profile",
          detail:
            "It ties an agent to an environment and sets how much the agent may do alone (approvals, parallel Tasks, budget). New Works and intake rules use it.",
          href: "/app/teams",
          action: "Open Teams",
        },
      ]),
    );
  }, [dismissed]);
  if (dismissed || !steps || steps.every((step) => step.done)) return null;
  return (
    <Panel
      title="Getting Started"
      action={
        <button
          className="text-button"
          onClick={() => {
            localStorage.setItem(dismissedKey, "1");
            setDismissed(true);
          }}
        >
          Hide
        </button>
      }
    >
      <p className="panel-description">
        A few things are still missing before you can run your first Work. The Guided Setup does all
        of it in four steps (engine, agent, environment, Profile) and ends with a test Work.{" "}
        <a className="button button-primary" href="/app/setup">
          Start the Guided Setup
        </a>
      </p>
      {steps.map((step) => (
        <p className="status-row" key={step.title}>
          {step.done ? <CheckCircle2 size={16} /> : <Circle size={16} />}{" "}
          <span>
            <strong>{step.title}</strong>
            {step.done ? " · done" : ` — ${step.detail} `}
            {!step.done && <a href={step.href}>{step.action}</a>}
          </span>
        </p>
      ))}
    </Panel>
  );
}
