import express from "express";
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
      response.status(422).json({ error: "profileId required" });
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
  return router;
}
