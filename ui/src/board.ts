import type { BoardEntry } from "@overlord/core/domain";
import { useEffect, useState } from "react";
import { list } from "./api";

/** The open Works of the Board, refreshed while the console is open. */
export function useBoard(active: boolean, intervalMs = 5000): BoardEntry[] {
  const [entries, setEntries] = useState<BoardEntry[]>([]);
  useEffect(() => {
    if (!active) return;
    let mounted = true;
    const load = () =>
      void list<BoardEntry>("/board?state=open")
        .then(({ items }) => {
          if (mounted) setEntries(items);
        })
        .catch(() => undefined);
    load();
    const timer = setInterval(load, intervalMs);
    return () => {
      mounted = false;
      clearInterval(timer);
    };
  }, [active, intervalMs]);
  return entries;
}

/** How many Works wait for a decision of the owner. */
export const waitingCount = (entries: readonly BoardEntry[]) =>
  entries.filter((entry) => entry.awaiting.length > 0).length;
