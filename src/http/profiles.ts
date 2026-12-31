import express from "express";
import type { SqliteProfileRepository } from "@overlord/core/adapters/sqlite-profiles";
import { intakeRuleRequestSchema } from "../config/orchestration-config.js";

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
    const rule = intakeRuleRequestSchema.parse({
      ...(request.body ?? {}),
      id: String(request.params.id),
    });
    response.json(profiles.saveRule(rule));
  });
  return router;
}
