import { resolveRepositoryFromText, type Project } from "@overlord/core";
import type { LinearIssue } from "./client.js";
import type { LinearProjectMapping } from "./config.js";

export function routeIssue(
  issue: LinearIssue | null,
  teamId: string | undefined,
  linearProjectId: string | undefined,
  projects: Project[],
  mappings: LinearProjectMapping[],
): string | null {
  const repository = resolveRepositoryFromText(
    [issue?.description, issue?.title].filter(Boolean).join("\n"),
    projects,
  );
  if (repository !== undefined) return repository;

  const available = new Set(projects.map((project) => project.id));
  const tag = issue?.description?.match(/\\*\[repo=([A-Za-z0-9][A-Za-z0-9_-]*)\\*\]/i)?.[1];
  if (tag) return available.has(tag) ? tag : null;

  const labels = issue?.labels ?? [];
  const labeled = projects.filter((project) => labels.includes(`repo:${project.id}`));
  if (labeled.length === 1) return labeled[0].id;
  if (labeled.length > 1) return null;

  const exact = linearProjectId
    ? mappings.filter((mapping) => mapping.linearProjectId === linearProjectId)
    : [];
  const matched = exact.length
    ? exact
    : mappings.filter((mapping) => !mapping.linearProjectId && mapping.teamId === teamId);
  const eligible = matched.filter((mapping) => available.has(mapping.projectId));
  if (eligible.length === 1) return eligible[0].projectId;
  return !linearProjectId && !issue?.project && mappings.length === 0 && projects.length === 1
    ? projects[0].id
    : null;
}
