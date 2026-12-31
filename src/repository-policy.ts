import type {
  ApprovalEvent,
  AutonomyMode,
  AutonomyStep,
  Profile,
  Work,
} from "@overlord/core/domain";
import { stepBlocked, stepMode } from "./approval.js";
import { liveProfilePolicies } from "./work/task-execution.js";

/**
 * The gates of a Work that depend on its Profile and, for one repository, on the Profile's override (ADR 0016).
 * Each repository of a Work is gated by its own mode; one approval per step still covers the whole Work.
 */
export function repositoryPolicy(options: {
  profiles: { getProfile(id: string): Profile | undefined };
  approvals: { find(workId: string, step: AutonomyStep): ApprovalEvent | undefined };
}) {
  const mode = (step: "publish" | "pr", work: Work, repository?: string): AutonomyMode =>
    stepMode(step, liveProfilePolicies(options.profiles, work, repository)?.autonomy);
  const blocked = (step: "publish" | "pr", work: Work, repository?: string) => {
    const reason = stepBlocked(
      step,
      mode(step, work, repository),
      options.approvals.find(work.id, step),
    );
    return reason && repository ? `${repository}: ${reason}` : reason;
  };
  return {
    publishBlocked: (work: Work, repository?: string) => blocked("publish", work, repository),
    prBlocked: (work: Work, repository?: string) => blocked("pr", work, repository),
    /**
     * The `publish` mode of the Work as a whole, for asking the owner: `approve` when any attached repository
     * needs it. Before the first checkout it is the Profile's.
     */
    publishMode(work: Work, repositories: readonly string[]): AutonomyMode {
      const modes = (repositories.length ? repositories : [undefined]).map((repository) =>
        mode("publish", work, repository),
      );
      return modes.includes("approve") ? "approve" : modes.includes("auto") ? "auto" : "off";
    },
    /** A Work cannot change environment, so it cannot attach a repository that requires another one. */
    checkoutRefused(work: Work, repository: string): string | null {
      const profile = options.profiles.getProfile(work.route.profileId);
      const required = profile?.repositories?.[repository.toLowerCase()]?.environment;
      if (!required || required === work.route.environment.id) return null;
      return `${repository} requires the ${required} environment, but this Work runs in ${work.route.environment.id}. Start a new Work with it as a reference repository.`;
    },
  };
}
