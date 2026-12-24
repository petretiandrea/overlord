import type { AwaitingStep, BoardEntry, BoardStage } from "../board";
import { Empty } from "../components";

const COLUMNS: readonly (readonly [BoardStage, string, string])[] = [
  ["requirements", "Requirements", "The agent writes what must be true at the end"],
  ["plan", "Plan", "Tasks and who does each"],
  ["running", "Running", "Tasks work in their own folders"],
  ["pull_request", "Pull request", "Waiting for review"],
  ["done", "Done", "Merged or closed"],
];
const ASK: Record<AwaitingStep, string> = {
  requirements: "Approve requirements",
  plan: "Approve plan",
  publish: "Approve publishing",
};
const DONE_SHOWN = 8;

export interface BoardCard {
  id: string;
  title: string;
  source: string;
  team: string;
}

/** Every Work as a card in the column of how far it got; an amber notch marks what waits for the owner. */
export function Board({
  cards,
  board,
  onOpen,
}: {
  cards: readonly BoardCard[];
  board: readonly BoardEntry[];
  onOpen: (id: string) => void;
}) {
  const entryOf = (id: string) => board.find((entry) => entry.workId === id);
  if (!cards.length)
    return <Empty title="No Works yet" description="Start one from a request or a Linear issue." />;
  return (
    <div className="board">
      {COLUMNS.map(([stage, name, hint]) => {
        const inColumn = cards.filter(
          (card) => (entryOf(card.id)?.stage ?? "requirements") === stage,
        );
        const shown = stage === "done" ? inColumn.slice(0, DONE_SHOWN) : inColumn;
        return (
          <section key={stage} className="board-column" aria-label={name}>
            <header>
              <h2>
                {name} <span className="mono">{inColumn.length}</span>
              </h2>
              <small>{hint}</small>
            </header>
            {shown.map((card) => {
              const entry = entryOf(card.id);
              const ask = entry?.awaiting[0];
              return (
                <a
                  key={card.id}
                  className={`board-card ${ask ? "needs" : ""}`}
                  href={`/app/dashboard?work=${encodeURIComponent(card.id)}`}
                  onClick={(event) => {
                    event.preventDefault();
                    onOpen(card.id);
                  }}
                >
                  <strong>{card.title}</strong>
                  <small>
                    {card.source} · {card.team}
                  </small>
                  {ask && <span className="board-ask">{ASK[ask]}</span>}
                  {entry && entry.progress.total > 0 && (
                    <small>
                      {entry.progress.done} of {entry.progress.total} Tasks done
                      {entry.progress.failed > 0 && `, ${entry.progress.failed} failed`}
                    </small>
                  )}
                </a>
              );
            })}
            {inColumn.length > shown.length && (
              <small className="board-more">{inColumn.length - shown.length} older Works</small>
            )}
          </section>
        );
      })}
    </div>
  );
}
