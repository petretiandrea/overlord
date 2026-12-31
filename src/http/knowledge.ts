import express from "express";
import type { HttpExtension } from "@overlord/provider";
import type { KnowledgeStore } from "../knowledge.js";

/** The owner's notes shared across Works, over HTTP. */
export function knowledgeHttp(store: KnowledgeStore): HttpExtension {
  const protectedRouter = express.Router();
  protectedRouter.get("/knowledge", (_request, response) => response.json(store.list()));
  protectedRouter.post("/knowledge", (request, response) => {
    response.status(201).json(
      store.add({
        repository: request.body?.repository,
        text: request.body?.text,
        source: "admin",
      }),
    );
  });
  protectedRouter.patch("/knowledge/:id", (request, response) => {
    const body = request.body ?? {};
    if (
      (body.obsolete !== undefined && typeof body.obsolete !== "boolean") ||
      (body.expiresAt !== undefined &&
        body.expiresAt !== null &&
        typeof body.expiresAt !== "string")
    ) {
      response.status(422).json({ error: "obsolete must be boolean, expiresAt a date or null" });
      return;
    }
    const note = store.update(String(request.params.id), {
      obsolete: body.obsolete,
      expiresAt: body.expiresAt,
    });
    if (!note) response.status(404).json({ error: "Note not found" });
    else response.json(note);
  });
  protectedRouter.delete("/knowledge/:id", (request, response) => {
    if (!store.remove(String(request.params.id)))
      response.status(404).json({ error: "Note not found" });
    else response.status(204).end();
  });
  return { protectedRouter, close: async () => {} };
}
