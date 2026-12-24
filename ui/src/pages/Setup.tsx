import { useEffect, useState } from "react";
import { CheckCircle2, Circle } from "lucide-react";
import type { EnvironmentBlueprint, OrchestrationConfig, Work } from "@overlord/core/domain";
import { api, type AgentDefinition } from "../api";
import { Notice, PageHeader, Panel } from "../components";

type Engine = "codex" | "claude";
type Toolchain = "node" | "python" | "custom";
const defaultBase = "overlord-default:codex-node24";

export const roles = {
  developer: {
    label: "Developer",
    name: "Developer",
    instructions:
      "You are a software developer. Read the code before changing it, make small, verifiable changes, run the project's tests and describe what you did and why.",
  },
  reviewer: {
    label: "Code reviewer",
    name: "Reviewer",
    instructions:
      "You are a code reviewer. Read the changes and the surrounding code, look for bugs, regressions and missing tests, and reply with concrete findings ordered by severity. Do not modify the code.",
  },
  custom: { label: "Custom", name: "", instructions: "" },
} as const;
export type Role = keyof typeof roles;

/** Commands that turn the bundled base image into the project's toolchain. */
export const toolchains: Record<Toolchain, { label: string; initialize: string[]; hint: string }> =
  {
    node: {
      label: "Node.js / TypeScript",
      initialize: [],
      hint: "Node 24, npm, git and the GitHub CLI are already in the base image.",
    },
    python: {
      label: "Python",
      initialize: [
        "apt-get update && apt-get install -y python3 python3-pip python3-venv && rm -rf /var/lib/apt/lists/*",
      ],
      hint: "Adds Python 3, pip and venv to the base image.",
    },
    custom: {
      label: "Other (my own commands)",
      initialize: [],
      hint: "You write the installation commands. They run once, with network access and as root, when the image is built.",
    },
  };

const lines = (value: string) =>
  value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
const slug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);

const titles = ["Engine", "Agent", "Environment", "Test"];

export function SetupPage() {
  const [step, setStep] = useState(0);
  const [engine, setEngine] = useState<Engine>("codex");
  const [codexOk, setCodexOk] = useState(false);
  const [claudeOk, setClaudeOk] = useState(false);
  const [claudeToken, setClaudeToken] = useState("");
  const [role, setRole] = useState<Role>("developer");
  const [agentName, setAgentName] = useState<string>(roles.developer.name);
  const [instructions, setInstructions] = useState<string>(roles.developer.instructions);
  const [config, setConfig] = useState<OrchestrationConfig & { revision: number }>();
  const [envMode, setEnvMode] = useState<"existing" | "new">("existing");
  const [envId, setEnvId] = useState("");
  const [envName, setEnvName] = useState("project");
  const [toolchain, setToolchain] = useState<Toolchain>("node");
  const [initialize, setInitialize] = useState("");
  const [setup, setSetup] = useState("");
  const [verify, setVerify] = useState("");
  const [runTest, setRunTest] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [log, setLog] = useState<string[]>([]);

  async function refresh() {
    const [codex, claude, next] = await Promise.all([
      api<{ codex: boolean }>("/setup/status"),
      api<{ configured: boolean }>("/setup/claude"),
      api<{ configuration: OrchestrationConfig & { revision: number } }>(
        "/orchestration/configuration",
      ),
    ]);
    setCodexOk(codex.codex);
    setClaudeOk(claude.configured);
    setConfig(next.configuration);
    setEnvId((current) => current || next.configuration.environments[0]?.id || "");
    if (!next.configuration.environments.length) setEnvMode("new");
  }
  useEffect(() => {
    void refresh().catch((e) => setError(String(e)));
    const timer = setInterval(() => void refresh().catch(() => {}), 4000);
    return () => clearInterval(timer);
  }, []);

  const engineReady = engine === "codex" ? codexOk : claudeOk;
  const newEnvId = slug(envName) || "project";
  const blueprint: EnvironmentBlueprint = {
    base: defaultBase,
    initialize: toolchain === "custom" ? lines(initialize) : toolchains[toolchain].initialize,
    setup: lines(setup),
    verify: lines(verify),
    timeoutMs: 600000,
    env: {},
    cache: true,
  };
  const environmentLabel = envMode === "existing" ? envId : newEnvId;
  const canNext = [
    engineReady,
    agentName.trim().length > 0,
    envMode === "existing" ? !!envId : !!slug(envName),
    true,
  ][step];

  async function finish() {
    setBusy(true);
    setError("");
    setLog([]);
    const done: string[] = [];
    try {
      const agent = await api<AgentDefinition>("/agents", {
        method: "POST",
        body: JSON.stringify({
          name: agentName.trim(),
          instructions,
          enabled: true,
          agentSelection: { provider: engine },
        }),
      });
      done.push(`Agent “${agent.name}” created.`);
      setLog([...done]);
      if (envMode === "new") {
        if (config?.environments.some((env) => env.id === newEnvId))
          throw new Error(`An environment “${newEnvId}” already exists: choose another name.`);
        await api(`/definitions/environments/${encodeURIComponent(newEnvId)}`, {
          method: "PUT",
          body: JSON.stringify({
            expectedRevision: config?.revision,
            definition: {
              id: newEnvId,
              version: 1,
              backend: "docker",
              capabilities: ["exec"],
              configuration: { user: "1000:1000" },
              blueprint,
              network: "egress",
            },
          }),
        });
        done.push(`Environment “${newEnvId}” created.`);
        setLog([...done]);
      }
      const profileId = slug(agentName) || "default";
      await api(`/profiles/${encodeURIComponent(profileId)}`, {
        method: "PUT",
        body: JSON.stringify({
          id: profileId,
          version: 0,
          name: agentName.trim(),
          autonomy: {},
          allowedAgents: [agent.id],
          coordinator: agent.id,
          defaultEnvironment: environmentLabel,
        }),
      });
      done.push(`Profile “${profileId}” created.`);
      setLog([...done]);
      if (runTest) {
        const work = await api<Work>("/work", {
          method: "POST",
          body: JSON.stringify({
            prompt:
              "Introduce yourself in two lines, then check the environment: show the versions of git, node and the project's main tools and write a short summary. Do not change anything.",
            agentId: agent.id,
            environmentId: environmentLabel,
            profileId,
            idempotencyKey: crypto.randomUUID(),
          }),
        });
        history.pushState(null, "", `/app/dashboard?work=${encodeURIComponent(work.id)}`);
        dispatchEvent(new PopStateEvent("popstate"));
        return;
      }
      setStep(4);
    } catch (reason) {
      setError(
        (reason instanceof Error ? reason.message : String(reason)) +
          (done.length ? ` Already done: ${done.join(" ")}` : ""),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader
        eyebrow="CONFIGURATION"
        title="Guided Setup"
        description="In four steps you get everything a Work needs: the engine, an agent, its environment and a Profile that ties them together (how much the agent may do alone). It ends with a test Work that changes nothing."
      />
      {error && <Notice tone="error">{error}</Notice>}
      <ol className="progress-steps" aria-label="Steps">
        {titles.map((title, index) => (
          <li
            key={title}
            className={`progress-step ${index < step ? "progress-done" : index === step ? "progress-current" : ""}`}
          >
            {index < step ? <CheckCircle2 size={16} /> : <Circle size={16} />} {index + 1}. {title}
          </li>
        ))}
      </ol>
      {step === 0 && (
        <Panel title="1. Which engine will do the work?">
          <p className="panel-description">
            The engine is the program that reasons and writes the code. It uses your subscription:
            no other keys are needed.
          </p>
          <div className="form-grid">
            <label>
              <input
                type="radio"
                checked={engine === "codex"}
                onChange={() => setEngine("codex")}
              />{" "}
              Codex (ChatGPT subscription) {codexOk ? "· connected" : "· not connected"}
            </label>
            <label>
              <input
                type="radio"
                checked={engine === "claude"}
                onChange={() => setEngine("claude")}
              />{" "}
              Claude Code (Claude subscription or API key){" "}
              {claudeOk ? "· connected" : "· not connected"}
            </label>
          </div>
          {engine === "codex" && !codexOk && (
            <Notice>
              Codex requires a device-code sign-in. Open it in{" "}
              <a href="/app/integrations" target="_blank" rel="noreferrer">
                Connections
              </a>
              , complete the sign-in and come back here: this page updates by itself.
            </Notice>
          )}
          {engine === "claude" && !claudeOk && (
            <form
              className="form-grid"
              onSubmit={(event) => {
                event.preventDefault();
                setBusy(true);
                setError("");
                void api("/setup/claude", {
                  method: "PUT",
                  body: JSON.stringify({ kind: "oauth", value: claudeToken }),
                })
                  .then(() => {
                    setClaudeToken("");
                    return refresh();
                  })
                  .catch((e) => setError(e instanceof Error ? e.message : String(e)))
                  .finally(() => setBusy(false));
              }}
            >
              <p className="helper">
                On your computer run <code>claude setup-token</code> and paste the token here.
              </p>
              <label>
                Token
                <input
                  type="password"
                  autoComplete="off"
                  required
                  value={claudeToken}
                  onChange={(event) => setClaudeToken(event.target.value)}
                />
              </label>
              <button className="button button-primary" disabled={busy}>
                Save token
              </button>
            </form>
          )}
        </Panel>
      )}
      {step === 1 && (
        <Panel title="2. What role does the agent have?">
          <p className="panel-description">
            The instructions tell the agent how to work. You can change them any time from the
            Agents page.
          </p>
          <div className="form-grid">
            <label>
              Starting role
              <select
                value={role}
                onChange={(event) => {
                  const next = event.target.value as Role;
                  setRole(next);
                  if (next !== "custom") {
                    setAgentName(roles[next].name);
                    setInstructions(roles[next].instructions);
                  }
                }}
              >
                {Object.entries(roles).map(([id, value]) => (
                  <option key={id} value={id}>
                    {value.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Name
              <input
                required
                maxLength={100}
                value={agentName}
                onChange={(event) => setAgentName(event.target.value)}
              />
            </label>
            <label>
              Instructions
              <textarea
                rows={6}
                maxLength={20000}
                value={instructions}
                onChange={(event) => setInstructions(event.target.value)}
              />
            </label>
          </div>
          {role === "reviewer" && (
            <p className="helper">
              The reviewer role exists only in the instructions: the system does not yet enforce
              that the agent cannot publish.
            </p>
          )}
        </Panel>
      )}
      {step === 2 && (
        <Panel title="3. Which environment does it work in?">
          <p className="panel-description">
            The environment is the isolated machine with your project's tools. If you don't know
            them yet, start with the default one: you can change it under Environments.
          </p>
          {!!config?.environments.length && (
            <div className="form-grid">
              <label>
                <input
                  type="radio"
                  checked={envMode === "existing"}
                  onChange={() => setEnvMode("existing")}
                />{" "}
                Use an existing environment
              </label>
              {envMode === "existing" && (
                <select value={envId} onChange={(event) => setEnvId(event.target.value)}>
                  {config.environments.map((env) => (
                    <option key={env.id} value={env.id}>
                      {env.id}
                    </option>
                  ))}
                </select>
              )}
              <label>
                <input
                  type="radio"
                  checked={envMode === "new"}
                  onChange={() => setEnvMode("new")}
                />{" "}
                Create a new one
              </label>
            </div>
          )}
          {envMode === "new" && (
            <div className="form-grid">
              <label>
                Name (becomes the identifier: <code>{newEnvId}</code>)
                <input value={envName} onChange={(event) => setEnvName(event.target.value)} />
              </label>
              <label>
                With which tools?
                <select
                  value={toolchain}
                  onChange={(event) => setToolchain(event.target.value as Toolchain)}
                >
                  {Object.entries(toolchains).map(([id, value]) => (
                    <option key={id} value={id}>
                      {value.label}
                    </option>
                  ))}
                </select>
              </label>
              <p className="helper">{toolchains[toolchain].hint}</p>
              {toolchain === "custom" && (
                <label>
                  Installation (one command per line)
                  <textarea
                    value={initialize}
                    onChange={(event) => setInitialize(event.target.value)}
                  />
                </label>
              )}
              <label>
                Project preparation <span className="optional">optional</span>
                <textarea
                  placeholder="npm ci"
                  value={setup}
                  onChange={(event) => setSetup(event.target.value)}
                />
              </label>
              <p className="helper">
                Run once for each cloned repository, inside its folder (for example to install
                dependencies).
              </p>
              <label>
                Verification <span className="optional">optional</span>
                <textarea
                  placeholder={"npm test\nnpm run lint"}
                  value={verify}
                  onChange={(event) => setVerify(event.target.value)}
                />
              </label>
              <p className="helper">
                Commands Overlord runs itself to check the agent's work before a pull request.
              </p>
            </div>
          )}
        </Panel>
      )}
      {step === 3 && (
        <Panel title="4. Summary and test">
          <p>
            Creating the agent <strong>{agentName}</strong> with the engine{" "}
            <strong>{engine === "codex" ? "Codex" : "Claude Code"}</strong>
            {envMode === "new" ? (
              <>
                , together with a new environment <strong>{newEnvId}</strong> (
                {toolchains[toolchain].label})
              </>
            ) : (
              <>
                , in the environment <strong>{envId}</strong>
              </>
            )}
            , plus a Profile named <strong>{slug(agentName) || "default"}</strong> that uses them.
            You can tune its approvals and budget later under Profiles.
          </p>
          <label>
            <input
              type="checkbox"
              checked={runTest}
              onChange={(event) => setRunTest(event.target.checked)}
            />{" "}
            Start a test Work right away
          </label>
          <p className="helper">
            The test asks the agent to introduce itself and show the tool versions, without changing
            anything. The first time it builds the environment image and can take a few minutes; it
            will use a little of your subscription.
          </p>
          {!!log.length && <Notice tone="success">{log.join(" ")}</Notice>}
        </Panel>
      )}
      {step === 4 && (
        <Panel title="Done">
          <p>{log.join(" ")} The agent and its Profile are ready.</p>
          <p>
            <a className="button button-primary" href="/app/dashboard">
              Start a Work
            </a>
          </p>
        </Panel>
      )}
      {step < 4 && (
        <div className="actions-row">
          {step > 0 && (
            <button className="button" disabled={busy} onClick={() => setStep(step - 1)}>
              Back
            </button>
          )}
          {step < 3 ? (
            <button
              className="button button-primary"
              disabled={!canNext}
              onClick={() => setStep(step + 1)}
            >
              Next
            </button>
          ) : (
            <button className="button button-primary" disabled={busy} onClick={() => void finish()}>
              {busy ? "Creating…" : runTest ? "Create and start the test" : "Create"}
            </button>
          )}
          {step === 0 && !engineReady && (
            <span className="helper">Connect the engine to continue.</span>
          )}
        </div>
      )}
    </>
  );
}
