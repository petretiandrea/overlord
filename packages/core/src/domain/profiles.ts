/**
 * Profile and Intake rule replace the Binding (ADR 0017, design v3 section 4).
 * A Profile is a named, reusable set of working policies; an Intake rule only says when an event starts a Work
 * and which Profile applies. Pure: persistence and wiring sit on top.
 */
import { validateAutonomy, type AutonomySettings } from "./autonomy.js";
import type { WorkBudget } from "./execution-policy.js";
import type { TriggerEvent } from "./orchestration.js";

export interface ProfileRepositoryOverride {
  autonomy?: AutonomySettings;
  environment?: string;
}

export interface Profile {
  id: string;
  version: number;
  name: string;
  autonomy: AutonomySettings;
  budget?: WorkBudget;
  /** Registry agent ids or roles a Task may use. Empty means only the coordinator. */
  allowedAgents: string[];
  coordinator: string;
  defaultEnvironment: string;
  /** Delay before the first approval reminder (ms); default 24 hours. */
  reminderAfterMs?: number;
  /** Cap on correction Tasks per Work (ADR 0021); default 3. */
  maxFeedbackCorrections?: number;
  /** Tasks of one Work that may run at the same time; default 2. */
  maxParallelTasks?: number;
  /** Keys are `owner/name`, lower-cased. */
  repositories?: Record<string, ProfileRepositoryOverride>;
}

export interface IntakeRule {
  id: string;
  version: number;
  enabled: boolean;
  integrationId: string;
  match: { project?: string; team?: string; attributes?: Readonly<Record<string, string>> };
  priority: number;
  profileId: string;
  repositoryHints?: readonly string[];
}

export const PROFILE_DEFAULTS = {
  reminderAfterMs: 24 * 60 * 60 * 1000,
  maxFeedbackCorrections: 3,
  maxParallelTasks: 2,
} as const;

export class ProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileError";
  }
}

const REPOSITORY = /^[a-z0-9._-]+\/[a-z0-9._-]+$/;

/** Validates a Profile from untrusted input and returns it normalised (repository keys lower-cased). */
export function validateProfile(input: unknown): Profile {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new ProfileError("profile must be an object");
  const p = input as Record<string, unknown>;
  const text = (value: unknown, name: string): string => {
    if (typeof value !== "string" || !value.trim() || value.length > 200)
      throw new ProfileError(`Invalid ${name}`);
    return value.trim();
  };
  const count = (value: unknown, name: string, min: number, max: number): number | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
      throw new ProfileError(`Invalid ${name}`);
    return value;
  };
  const allowedAgents = p.allowedAgents ?? [];
  if (!Array.isArray(allowedAgents) || allowedAgents.length > 100)
    throw new ProfileError("Invalid allowedAgents");
  let repositories: Record<string, ProfileRepositoryOverride> | undefined;
  if (p.repositories !== undefined) {
    if (!p.repositories || typeof p.repositories !== "object" || Array.isArray(p.repositories))
      throw new ProfileError("Invalid repositories");
    repositories = {};
    for (const [key, raw] of Object.entries(p.repositories)) {
      const name = key.toLowerCase();
      if (!REPOSITORY.test(name)) throw new ProfileError(`Invalid repository ${key}`);
      const o = (raw ?? {}) as Record<string, unknown>;
      repositories[name] = {
        ...(o.autonomy !== undefined && { autonomy: validateAutonomy(o.autonomy) }),
        ...(o.environment !== undefined && { environment: text(o.environment, "environment") }),
      };
    }
  }
  const budget = p.budget as WorkBudget | undefined;
  if (budget !== undefined) {
    if (!budget || typeof budget !== "object" || Array.isArray(budget))
      throw new ProfileError("Invalid budget");
    for (const [key, value] of Object.entries(budget))
      if (
        !["maxTokens", "maxCostUsd", "maxExecutions", "maxMinutes"].includes(key) ||
        typeof value !== "number" ||
        !(value > 0)
      )
        throw new ProfileError(`Invalid budget ${key}`);
  }
  const profile: Profile = {
    id: text(p.id, "id"),
    version: count(p.version, "version", 1, 1_000_000) ?? 1,
    name: text(p.name, "name"),
    autonomy: validateAutonomy(p.autonomy),
    allowedAgents: allowedAgents.map((agent) => text(agent, "allowedAgents item")),
    coordinator: text(p.coordinator, "coordinator"),
    defaultEnvironment: text(p.defaultEnvironment, "defaultEnvironment"),
    ...(budget !== undefined && { budget }),
    ...(repositories && { repositories }),
  };
  const reminder = count(p.reminderAfterMs, "reminderAfterMs", 60_000, 30 * 86_400_000);
  const corrections = count(p.maxFeedbackCorrections, "maxFeedbackCorrections", 0, 20);
  const parallel = count(p.maxParallelTasks, "maxParallelTasks", 1, 20);
  if (reminder !== undefined) profile.reminderAfterMs = reminder;
  if (corrections !== undefined) profile.maxFeedbackCorrections = corrections;
  if (parallel !== undefined) profile.maxParallelTasks = parallel;
  return profile;
}

/** The effective policies of a Profile with defaults filled in, for one repository when named. */
export function effectiveProfile(profile: Profile, repository?: string) {
  const override = repository ? profile.repositories?.[repository.toLowerCase()] : undefined;
  return {
    autonomy: { ...profile.autonomy, ...override?.autonomy },
    environment: override?.environment ?? profile.defaultEnvironment,
    reminderAfterMs: profile.reminderAfterMs ?? PROFILE_DEFAULTS.reminderAfterMs,
    maxFeedbackCorrections:
      profile.maxFeedbackCorrections ?? PROFILE_DEFAULTS.maxFeedbackCorrections,
    maxParallelTasks: profile.maxParallelTasks ?? PROFILE_DEFAULTS.maxParallelTasks,
    budget: profile.budget,
  };
}

export type IntakeDecision =
  | { outcome: "routed"; rule: IntakeRule; profile: Profile; reason: string }
  | { outcome: "unroutable"; reason: string };

const specificity = (rule: IntakeRule) => (rule.match.project ? 2 : rule.match.team ? 1 : 0);

/**
 * Picks the rule for an event: the most specific (project, then team, then attributes), then the higher
 * priority; a tie at equal specificity and priority fails closed, as the Binding did. The rule must point at
 * an existing Profile.
 */
export function resolveIntake(
  event: TriggerEvent,
  rules: readonly IntakeRule[],
  profiles: readonly Profile[],
): IntakeDecision {
  const candidates = rules
    .filter(
      (rule) =>
        rule.enabled &&
        rule.integrationId === event.integrationId &&
        (rule.match.project === undefined || rule.match.project === event.context.project) &&
        (rule.match.team === undefined || rule.match.team === event.context.team) &&
        Object.entries(rule.match.attributes ?? {}).every(
          ([key, value]) => event.context[key] === value,
        ),
    )
    .sort((a, b) => specificity(b) - specificity(a) || b.priority - a.priority);
  const rule = candidates[0];
  if (!rule) return { outcome: "unroutable", reason: "No intake rule matches the event" };
  const next = candidates[1];
  if (next && specificity(rule) === specificity(next) && rule.priority === next.priority)
    return {
      outcome: "unroutable",
      reason: "Ambiguous intake rules at equal specificity and priority",
    };
  const profile = profiles.find((item) => item.id === rule.profileId);
  if (!profile)
    return { outcome: "unroutable", reason: "Intake rule references a missing Profile" };
  return {
    outcome: "routed",
    rule,
    profile,
    reason: `Rule ${rule.id}@${rule.version}; specificity=${specificity(rule)}; priority=${rule.priority}`,
  };
}

/** Allowed agents of a Profile: the coordinator plus the listed ids or roles. */
export function agentAllowed(profile: Profile, agentId: string, role?: string): boolean {
  return (
    agentId === profile.coordinator ||
    profile.allowedAgents.includes(agentId) ||
    (role !== undefined && profile.allowedAgents.includes(role))
  );
}
