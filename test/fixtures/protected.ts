import express from "express";

/** A console route behind the admin sign-in, for tests of the server's own access rules. */
export function protectedExtension() {
  const protectedRouter = express.Router();
  protectedRouter.get("/protected", (_request, response) => {
    response.json([]);
  });
  protectedRouter.post("/protected", (_request, response) => {
    response.status(201).json({});
  });
  return { protectedRouter, close: async () => {} };
}
