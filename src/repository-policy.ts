import type { Profile, Work } from "@overlord/core/domain";

/** A Work cannot change environment, so it cannot attach a repository that requires another one. */
export function checkoutRefused(
  profiles: { getProfile(id: string): Profile | undefined },
  work: Work,
  repository: string,
): string | null {
  const profile = profiles.getProfile(work.route.profileId);
  const required = profile?.repositories?.[repository.toLowerCase()]?.environment;
  if (!required || required === work.route.environment.id) return null;
  return `${repository} requires the ${required} environment, but this Work runs in ${work.route.environment.id}. Start a new Work with it as a reference repository.`;
}
