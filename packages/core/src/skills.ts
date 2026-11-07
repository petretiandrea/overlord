import { readFile } from "node:fs/promises";

/** Runtime handoff instructions belong to Overlord, independent of agent adapter. */
export function runtimeRequestSkill(): Promise<string> {
  return readFile(new URL("../skills/overlord-runtime-request/SKILL.md", import.meta.url), "utf8");
}
