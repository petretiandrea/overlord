import { useEffect, useState } from "react";
import type { RuntimeDescriptor } from "@overlord/core/domain";
import type { RuntimeLoginStatus, RuntimeModel } from "@overlord/core/application";
import { api } from "./api";

/** A registered agent engine as `GET /runtimes` returns it. */
export interface Runtime extends RuntimeDescriptor {
  /** The policy name that lets executions use the login. */
  credential: string;
  status: RuntimeLoginStatus & { workId: string | null };
}

export type { RuntimeModel };

export const fetchRuntimes = () =>
  api<{ runtimes: Runtime[] }>("/runtimes").then((data) => data.runtimes);

/** The engines once, for pages that only need their names and settings. */
export function useRuntimes() {
  const [runtimes, setRuntimes] = useState<Runtime[]>([]);
  useEffect(() => {
    void fetchRuntimes()
      .then(setRuntimes)
      .catch(() => setRuntimes([]));
  }, []);
  return runtimes;
}

/** "Codex or Claude Code": the engines in a sentence. */
export const engineNames = (runtimes: readonly Runtime[], last = "or") =>
  new Intl.ListFormat("en", { type: last === "or" ? "disjunction" : "conjunction" }).format(
    runtimes.map((runtime) => runtime.name),
  );
