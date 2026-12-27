import express from "express";
import { z } from "zod";
import { AutonomyError, ProfileError } from "@overlord/core/domain";
import type { SqliteProfileRepository } from "@overlord/core/adapters/sqlite-profiles";

const ruleRequest = z.strictObject({
  id: z.string().min(1).max(100),
  enabled: z.boolean(),
  integrationId: z.string().min(1).max(200),
  match: z.strictObject({
    project: z.string().min(1).max(200).optional(),
    team: z.string().min(1).max(200).optional(),
    attributes: z.record(z.string(), z.string()).optional(),
  }),
  priority: z.number().int().min(-1000).max(1000),
  profileId: z.string().min(1).max(100),
  repositoryHints: z.array(z.string().min(1).max(200)).max(50).optional(),
});

/** Admin API for Profiles and Intake rules (ADR 0017). Every PUT creates the next version. */
export function profilesHttp(
  profiles: Pick<
    SqliteProfileRepository,
    "listProfiles" | "getProfile" | "saveProfile" | "listRules" | "saveRule"
  >,
) {
  const router = express.Router();
  router.get("/profiles", (_request, response) =>
    response.json({ profiles: profiles.listProfiles() }),
  );
  router.get("/profiles/:id", (request, response) => {
    const version = request.query.version === undefined ? undefined : Number(request.query.version);
    const profile =
      version !== undefined && !Number.isInteger(version)
        ? undefined
        : profiles.getProfile(String(request.params.id), version);
    if (!profile) response.status(404).json({ error: "Profile not found" });
    else response.json(profile);
  });
  router.put("/profiles/:id", (request, response) => {
    // The repository assigns the version; a client-sent one is ignored.
    const body: Record<string, unknown> = {
      ...(request.body ?? {}),
      id: String(request.params.id),
    };
    delete body.version;
    response.json(profiles.saveProfile(body));
  });
  router.get("/intake-rules", (_request, response) =>
    response.json({ rules: profiles.listRules() }),
  );
  router.put("/intake-rules/:id", (request, response) => {
    const parsed = ruleRequest.safeParse({
      ...(request.body ?? {}),
      id: String(request.params.id),
    });
    if (!parsed.success) {
      response.status(422).json({ error: "Invalid intake rule" });
      return;
    }
    response.json(profiles.saveRule(parsed.data));
  });
  const errors: express.ErrorRequestHandler = (error, _request, response, next) => {
    if (
      error instanceof ProfileError ||
      error instanceof AutonomyError ||
      /missing Profile|intake rule/i.test(String(error?.message))
    )
      response.status(422).json({ error: error.message });
    else next(error);
  };
  router.use(errors);
  return router;
}
