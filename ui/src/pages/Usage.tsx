import { useEffect, useState } from "react";
import { page } from "../api";
import { Badge, Empty, Notice, PageHeader, Panel, PollNotice } from "../components";
import { usePoll } from "../poll";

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

/** The report with the first `pages` pages of Works. */
async function readUsage(pages: number) {
  let { data: report, next } = await page<UsageReport>("/usage");
  let read = 1;
  for (; read < pages && next; read++) {
    const result = await page<UsageReport>("/usage", next);
    report = { ...result.data, works: [...report.works, ...result.data.works] };
    next = result.next;
  }
  return { report, pages: read, more: next !== null };
}

export function UsagePage() {
  const [pages, setPages] = useState(1);
  const usage = usePoll("usage", () => readUsage(pages), { intervalMs: 30_000 });
  useEffect(() => {
    if (pages > 1) void usage.refresh();
  }, [pages]);
  const header = (
    <PageHeader
      eyebrow="WORK"
      title="Costs and usage"
      description="Tokens, time and cost per execution, aggregated by agent and by Work. Spending limits are set in each Team (budget)."
    />
  );
  if (!usage.data)
    return (
      <>
        {header}
        {usage.loading && <Notice>Loading usage…</Notice>}
        <PollNotice poll={usage} what="usage" />
      </>
    );
  const { report, more } = usage.data;
  const loadingMore = usage.data.pages < pages && !usage.error;
  return (
    <>
      {header}
      <PollNotice poll={usage} what="usage" />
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
        {more && (
          <button
            className="button"
            disabled={loadingMore}
            onClick={() => setPages(usage.data!.pages + 1)}
          >
            {loadingMore ? "Loading…" : "Show older Works"}
          </button>
        )}
      </Panel>
    </>
  );
}
