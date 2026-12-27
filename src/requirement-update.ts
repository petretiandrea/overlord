import type { UnitOfWork } from "@overlord/core/application";
import type { Requirement, RequirementActor, RequirementUpdate } from "@overlord/core/domain";
import type { SqliteRequirementRepository } from "@overlord/core/adapters/sqlite-requirements";
import type { SqliteTaskRepository } from "@overlord/core/adapters/sqlite-tasks";

/**
 * Changes a requirement and flags the Tasks that serve it, in one unit of work: the plan never misses a change
 * the requirements already show. Nothing is blocked.
 */
export function updateRequirementAndFlag(
  stores: {
    uow: UnitOfWork;
    requirements: Pick<SqliteRequirementRepository, "update">;
    plans?: Pick<SqliteTaskRepository, "flagForRequirement">;
  },
  workId: string,
  id: string,
  update: RequirementUpdate,
  actor: RequirementActor,
  now: string,
): Requirement[] {
  return stores.uow.transaction(() => {
    const requirements = stores.requirements.update(workId, id, update, actor, now);
    stores.plans?.flagForRequirement(workId, id, now);
    return requirements;
  });
}
