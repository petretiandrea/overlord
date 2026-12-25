import type { Profile } from "@overlord/core/domain";

export const GENERAL_TEAM_ID = "general";

/**
 * Makes sure a Team made of the general agent alone exists, the way the general agent itself always does. An Intake
 * rule for requests that need no specialists can point at it. It is created once, with the defaults of every step;
 * after that the owner owns it: a new version is never overwritten and a missing environment is no reason to guess.
 */
export function ensureGeneralTeam(
  profiles: {
    getProfile(id: string): Profile | undefined;
    saveProfile(input: unknown): Profile;
  },
  environments: readonly { id: string }[],
  agentId = "default",
): Profile | null {
  if (profiles.getProfile(GENERAL_TEAM_ID)) return null;
  const environment = environments[0];
  if (!environment) return null;
  return profiles.saveProfile({
    id: GENERAL_TEAM_ID,
    name: "General agent",
    autonomy: {},
    allowedAgents: [],
    coordinator: agentId,
    defaultEnvironment: environment.id,
  });
}
