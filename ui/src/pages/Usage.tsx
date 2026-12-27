import { useEffect, useState } from "react";
import { page } from "../api";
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
  const [next, setNext] = useState<string | null>(null);
  useEffect(() => {
    void page<UsageReport>("/usage").then(({ data, next }) => {
      setReport(data);
      setNext(next);
    });
  }, []);
  async function more() {
    const result = await page<UsageReport>("/usage", next);
    setReport((current) => ({
      ...result.data,
      works: [...(current?.works ?? []), ...result.data.works],
    }));
    setNext(result.next);
  }
  if (!report) return null;
  return (
    <>
      <PageHeader
        eyebrow="WORK"
        title="Costs and usage"
        description="Tokens, time and cost per execution, aggregated by agent and by Work. Spending limits are set in each Team (budget)."
      />
      <Panel title="Total">
        <p>
          {report.total.executions} {report.total.executions === 1 ? "execution" : "executions"} ·{" "}
          {tokens(report.total.inputTokens)} tokens in · {tokens(report.total.outputTokens)} tokens
          out · {cost(report.total.costUsd)} · {minutes(report.total.durationMs)}
        </p>
      </Panel>
      <Panel title="By agent">
        {report.agents.length ? (
          report.agents.map((agent) => (
            <p key={agent.agent}>
              <strong>{agent.agent}</strong>: {agent.executions}{" "}
              {agent.executions === 1 ? "execution" : "executions"} ·{" "}
              {tokens(agent.inputTokens + agent.outputTokens)} tokens · {cost(agent.costUsd)} ·{" "}
              {minutes(agent.durationMs)}
            </p>
          ))
        ) : (
          <Empty title="No data" description="No executions yet." />
        )}
      </Panel>
      <Panel title="By Work">
        {report.works.length ? (
          report.works.map((work) => (
            <p key={work.id}>
              <a href={"/app/dashboard?work=" + work.id}>{work.title}</a>{" "}
              <Badge value={work.status} /> · {work.executions}{" "}
              {work.executions === 1 ? "execution" : "executions"} ·{" "}
              {tokens(work.inputTokens + work.outputTokens)} tokens · {cost(work.costUsd)} ·{" "}
              {minutes(work.durationMs)}
            </p>
          ))
        ) : (
          <Empty title="No Works" description="No Works recorded." />
        )}
        {next && (
          <button className="button" onClick={() => void more()}>
            Show older Works
          </button>
        )}
      </Panel>
    </>
  );
}
