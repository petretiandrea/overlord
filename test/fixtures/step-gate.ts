import { StepGate, type StepGateSources } from "@overlord/core/application";

/** A step gate over nothing (no plan, no requirements, no decision, default modes) plus what a test gives it. */
export const testGate = (sources: Partial<StepGateSources> = {}) =>
  new StepGate({
    plan: (workId) => ({ workId, revision: 0, tasks: [] }),
    requirements: () => [],
    autonomy: () => undefined,
    repositories: () => [],
    approvals: {
      find: () => undefined,
      record: (event) => ({ event, recorded: true }),
      list: () => [],
    },
    work: { followUp: async () => {}, reopen: () => {} },
    ...sources,
  });
