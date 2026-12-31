import type { BoardEntry } from "@overlord/core/domain";
import { list } from "./api";
import { usePoll, type Poll } from "./poll";

/** The open Works of the Board, refreshed while the console is open. */
export function useBoard(active: boolean, intervalMs = 5000): Poll<BoardEntry[]> {
  return usePoll(
    active ? "board" : null,
    async () => (await list<BoardEntry>("/board?state=open")).items,
    { intervalMs },
  );
}

/** How many Works wait for a decision of the owner. */
export const waitingCount = (entries: readonly BoardEntry[]) =>
  entries.filter((entry) => entry.awaiting.length > 0).length;
