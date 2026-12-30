import express from "express";
import { z } from "zod";
import { EnvironmentError } from "@overlord/core/domain";
import type { WorkCommands } from "./work-commands.js";

/** The owner's commands on a Work over HTTP; what each one does is in `WorkCommands`. */
export function workCommandsHttp(commands: WorkCommands) {
  const router = express.Router();
  for (const command of ["cancel", "close", "retry"] as const)
    router.post(`/orchestration/works/:id/${command}`, async (request, response) => {
      await commands[command](String(request.params.id));
      response.status(202).json({ accepted: true });
    });
  router.post("/orchestration/works/:id/migrate", async (request, response) => {
    if (typeof request.body?.profileId !== "string") {
      response.status(400).json({ error: "profileId required" });
      return;
    }
    await commands.migrate(String(request.params.id), request.body.profileId);
    response.json({ migrated: true });
  });
  router.post("/work/:id/turns", async (request, response) => {
    await commands.followUp(
      String(request.params.id),
      request.body?.prompt,
      request.body?.idempotencyKey,
    );
    response.status(202).json({ queued: true });
  });
  const errors: express.ErrorRequestHandler = (error: unknown, _request, response, next) => {
    if (error instanceof EnvironmentError)
      response
        .status(
          error.code === "not_found"
            ? 404
            : error.code === "conflict"
              ? 409
              : error.code === "infrastructure"
                ? 503
                : 422,
        )
        .json({ error: error.message, code: error.code });
    else if (error instanceof z.ZodError)
      response
        .status(422)
        .json({ error: "Invalid orchestration configuration", issues: error.issues });
    else next(error);
  };
  router.use(errors);
  return router;
}
