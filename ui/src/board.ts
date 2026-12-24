import { useEffect, useState } from "react";
import { api } from "./api";

export type BoardStage = "requirements" | "plan" | "running" | "pull_request" | "done";
export type AwaitingStep = "requirements" | "plan" | "publish";

/** One Work as `GET /board` describes it: the column it belongs to and what waits for the owner. */
export interface BoardEntry {
  workId: string;
  stage: BoardStage;
  awaiting: AwaitingStep[];
  progress: { total: number; done: number; failed: number };
  pullRequests: { url: string; repository: string; number: number }[];
}

/** The Board, refreshed while the console is open. */
export function useBoard(active: boolean, intervalMs = 5000): BoardEntry[] {
  const [entries, setEntries] = useState<BoardEntry[]>([]);
  useEffect(() => {
    if (!active) return;
    let mounted = true;
    const load = () =>
      void api<BoardEntry[]>("/board")
        .then((value) => {
          if (mounted) setEntries(value);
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
