import { useState } from "react";
import { PageHeader } from "../components";

const STAGES = [
  ["Request", "You write it on the Board, assign a Linear issue, or a webhook or schedule fires."],
  [
    "Requirements",
    "The coordinator writes what must be true at the end. You can edit or waive each one.",
  ],
  ["Plan", "It splits the work into Tasks, says who does each and which wait for which."],
  [
    "Tasks run",
    "Each Task works in its own folder, in parallel when independent, with the agent chosen for it.",
  ],
  ["Pull request", "The Tasks are merged and published as a pull request."],
  ["Feedback", "Comments and failing checks on the pull request become correction Tasks."],
] as const;

interface Concept {
  name: string;
  what: string;
  detail: string;
  /** Stages (by index) this concept shapes. */
  hits: number[];
  why: string;
  href: string;
  cta: string;
}

const CONCEPTS: Record<string, Concept> = {
  work: {
    name: "Work",
    what: "One request carried out from start to end. It is a card on the Board.",
    detail:
      "A Work is one request: from a Linear issue, a webhook, a schedule or the New Work form. It keeps its requirements, plan, Tasks and pull request together, and moves across the Board as the steps finish.",
    hits: [0, 1, 2, 3, 4, 5],
    why: "Every step belongs to a Work.",
    href: "/app/dashboard",
    cta: "Open the Board",
  },
  team: {
    name: "Team",
    what: "A named way of working: who leads, which specialists help, where, and what waits for you.",
    detail:
      "A Team bundles a coordinator, optional specialists, an environment, the steps that wait for your approval, how many Tasks run at once and the budget. Different kinds of Work get different Teams: a careful one for risky code, a fast one for small changes.",
    hits: [1, 2, 3, 4, 5],
    why: "The Team decides who acts here and whether you approve.",
    href: "/app/teams",
    cta: "Open Teams",
  },
  agent: {
    name: "Agent",
    what: "An AI worker: an engine, instructions, skills and tools.",
    detail:
      "An agent is an engine (the program that reasons and writes code) with instructions and the skills and tools it may use. The coordinator leads a Work; specialists such as a reviewer take single Tasks when the plan says so.",
    hits: [1, 2, 3, 5],
    why: "Agents write the requirements, the plan and the code.",
    href: "/app/agents",
    cta: "Open Agents",
  },
  skill: {
    name: "Skills and tools",
    what: "Procedures and MCP servers you attach to agents.",
    detail:
      "A skill is a written procedure an agent follows, offered automatically when a request matches its pattern. A tool is an Overlord tool or an MCP server the agent may call. Both live in a library and are attached to agents.",
    hits: [3],
    why: "Skills guide the work; tools reach other systems.",
    href: "/app/agents?tab=skills",
    cta: "Open the library",
  },
  environment: {
    name: "Environment",
    what: "The isolated machine where the work happens.",
    detail:
      "An environment is a throw-away machine with the tools a project needs (image, setup, checks). A Team names the one it uses. Overlord never runs agent code on the controller.",
    hits: [3, 4],
    why: "Tasks and merges run inside the environment.",
    href: "/app/settings?tab=environments",
    cta: "Open environments",
  },
  trigger: {
    name: "Trigger",
    what: "What starts a Work on its own: Linear, webhooks, schedules.",
    detail:
      "Intake rules decide which Linear events start a Work and with which Team. Signed webhooks and schedules start Works too. Without a trigger you start Works by hand.",
    hits: [0],
    why: "A trigger turns an event into a Work, under a Team.",
    href: "/app/settings?tab=triggers",
    cta: "Open triggers",
  },
};

/** The path of a Work from request to pull request, and the pieces that shape it, each linking to its page. */
export function HowItWorksPage() {
  const [selected, setSelected] = useState<keyof typeof CONCEPTS>("work");
  const concept = CONCEPTS[selected];
  return (
    <>
      <PageHeader
        title="How it works"
        description="You describe what you want. A team of AI agents turns it into requirements and a plan, does the Tasks in parallel and opens a pull request. You decide at the steps you choose."
      />
      <ol className="flow" aria-label="Steps of a Work">
        {STAGES.map(([name, text], index) => {
          const lit = concept.hits.includes(index);
          return (
            <li key={name} className={`flow-stage ${lit ? "lit" : ""}`}>
              <small className="mono">{index + 1}</small>
              <strong>{name}</strong>
              <span>{text}</span>
              {lit && <small className="flow-why">{concept.why}</small>}
            </li>
          );
        })}
      </ol>
      <h2>The pieces</h2>
      <div className="concepts">
        {Object.entries(CONCEPTS).map(([id, entry]) => (
          <button
            key={id}
            className="concept"
            aria-pressed={selected === id}
            onClick={() => setSelected(id)}
          >
            <strong>{entry.name}</strong>
            <span>{entry.what}</span>
          </button>
        ))}
      </div>
      <section className="panel concept-detail">
        <div>
          <h2>{concept.name}</h2>
          <p>{concept.detail}</p>
        </div>
        <a className="button" href={concept.href}>
          {concept.cta}
        </a>
      </section>
      <section className="panel">
        <h2>Where to start</h2>
        <p>
          1. Connect an engine, GitHub and Linear under Integrations. 2. Create an agent under
          Agents. 3. Create a Team that uses it under Teams. 4. Start a Work from the Board and
          watch it move across the columns. Environments, triggers, repositories and limits are
          under Settings.
        </p>
      </section>
    </>
  );
}
