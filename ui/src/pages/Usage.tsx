import { useEffect, useState } from "react";
import { api } from "../api";
import { Badge, Empty, PageHeader, Panel } from "../components";

interface Totals {
  executions: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  durationMs: number;
}
interface UsageReport {
  total: Totals;
  agents: (Totals & { agent: string })[];
  works: (Totals & { id: string; title: string; status: string; agent: string })[];
}
const tokens = (n: number) => (n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n));
const minutes = (ms: number) => (ms / 60000).toFixed(1) + " min";
const cost = (n: number) => (n ? "$" + n.toFixed(2) : "—");

export function UsagePage() {
  const [report, setReport] = useState<UsageReport>();
  useEffect(() => {
    void api<UsageReport>("/usage").then(setReport);
  }, []);
  if (!report) return null;
  return (
    <>
      <PageHeader
        eyebrow="Consumi"
        title="Costi e consumi"
        description="Token, tempo e costo per esecuzione, aggregati per agente e per lavoro. I limiti si impostano in execution.budget."
      />
      <Panel title="Totale">
        <p>
          {report.total.executions} esecuzioni · {tokens(report.total.inputTokens)} token in ·{" "}
          {tokens(report.total.outputTokens)} token out · {cost(report.total.costUsd)} ·{" "}
          {minutes(report.total.durationMs)}
        </p>
      </Panel>
      <Panel title="Per agente">
        {report.agents.length ? (
          report.agents.map((agent) => (
            <p key={agent.agent}>
              <strong>{agent.agent}</strong>: {agent.executions} esecuzioni ·{" "}
              {tokens(agent.inputTokens + agent.outputTokens)} token · {cost(agent.costUsd)} ·{" "}
              {minutes(agent.durationMs)}
            </p>
          ))
        ) : (
          <Empty title="Nessun dato" description="Nessuna esecuzione ancora." />
        )}
      </Panel>
      <Panel title="Per lavoro">
        {report.works.length ? (
          report.works.map((work) => (
            <p key={work.id}>
              <a href={"/app/dashboard?work=" + work.id}>{work.title}</a>{" "}
              <Badge value={work.status} /> · {work.executions} esecuzioni ·{" "}
              {tokens(work.inputTokens + work.outputTokens)} token · {cost(work.costUsd)} ·{" "}
              {minutes(work.durationMs)}
            </p>
          ))
        ) : (
          <Empty title="Nessun lavoro" description="Nessun lavoro registrato." />
        )}
      </Panel>
    </>
  );
}
