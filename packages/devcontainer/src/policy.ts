import { readFile } from "node:fs/promises";
import JSON5 from "json5";

/** Reject Dev Container options that can cross the worker host boundary. */
export async function validateDevContainerPolicy(path: string): Promise<void> {
  const value: unknown = JSON5.parse(await readFile(path, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Dev Container configuration must be an object");
  const config = value as Record<string, unknown>;
  for (const key of [
    "dockerComposeFile",
    "service",
    "mounts",
    "workspaceMount",
    "runArgs",
    "initializeCommand",
    "privileged",
    "capAdd",
    "securityOpt",
    "features",
    "extends",
    "forwardPorts",
    "appPort",
  ]) {
    if (key in config)
      throw new Error(`Dev Container option ${key} requires operator-reviewed runtime policy`);
  }
}
