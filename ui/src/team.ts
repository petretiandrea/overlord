export type TeamMode = "auto" | "approve" | "off";
export type TeamStep =
  "requirements" | "plan" | "execution" | "publish" | "pr" | "feedback" | "merge";

// Kept in step with DEFAULT_AUTONOMY in the domain; the UI does not import runtime code from the core.
export const DEFAULT_MODES: Readonly<Record<TeamStep, TeamMode>> = {
  requirements: "auto",
  plan: "approve",
  execution: "auto",
  publish: "auto",
  pr: "auto",
  feedback: "auto",
  merge: "approve",
};

export const TEAM_STEPS: readonly (readonly [TeamStep, string, string])[] = [
  ["requirements", "Requirements", "The coordinator writes what must be true at the end."],
  ["plan", "Plan", "It splits the work into Tasks and says who does each."],
  ["execution", "Run the Tasks", "Tasks run in their own folders, in parallel when independent."],
  ["publish", "Publish", "Branches go to GitHub."],
  ["pr", "Pull request", "A pull request is opened for the changes."],
  ["feedback", "Review feedback", "Failing checks and reviews on the pull request are fixed."],
  ["merge", "Merge", "The pull request is merged. This always waits for you."],
];

const list = (items: readonly string[]) =>
  items.length > 1
    ? items.slice(0, -1).join(", ") + " and " + items[items.length - 1]
    : (items[0] ?? "");

/** A Team in a few plain sentences, so its settings can be read without knowing what each field means. */
export function teamSummary(team: {
  coordinator?: string;
  specialists: readonly string[];
  environment?: string;
  autonomy: Partial<Record<TeamStep, TeamMode>>;
  maxParallelTasks?: number;
  budget?: { maxCostUsd?: number; maxMinutes?: number };
}): string {
  const lead = team.coordinator || "The coordinator";
  const sentences = [
    team.specialists.length
      ? lead + " leads and may hand single Tasks to " + list(team.specialists) + "."
      : lead + " leads and works alone.",
  ];
  const where = team.environment
    ? "They work in " + team.environment
    : "No environment is chosen yet";
  sentences.push(
    team.maxParallelTasks
      ? where +
          ", up to " +
          team.maxParallelTasks +
          (team.maxParallelTasks === 1 ? " Task" : " Tasks") +
          " at once."
      : where + ".",
  );
  const limits = [
    team.budget?.maxCostUsd !== undefined ? "$" + team.budget.maxCostUsd : "",
    team.budget?.maxMinutes !== undefined ? team.budget.maxMinutes + " minutes" : "",
  ].filter(Boolean);
  if (limits.length) sentences.push("A Work may use up to " + list(limits) + ".");
  const modeOf = (step: TeamStep) => team.autonomy[step] ?? DEFAULT_MODES[step];
  const named = (mode: TeamMode) =>
    TEAM_STEPS.filter(([step]) => modeOf(step) === mode).map(([, name]) => name.toLowerCase());
  const approve = named("approve");
  const off = named("off");
  sentences.push(approve.length ? "You decide: " + list(approve) + "." : "Nothing waits for you.");
  if (off.length) sentences.push("Skipped: " + list(off) + ".");
  return sentences.join(" ");
}

/** Whether a step of the Team form has what it needs, so the timeline lets the owner move on. */
export function teamStepReady(
  stage: number,
  team: { id: string; name: string; coordinator: string; defaultEnvironment: string },
): boolean {
  if (stage === 0) return !!team.id.trim() && !!team.name.trim() && !!team.coordinator;
  if (stage === 1) return !!team.defaultEnvironment;
  return true;
}
