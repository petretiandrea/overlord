import { createHash } from "node:crypto";
import type { Project } from "./types.js";

export interface RepositoryCandidate {
  id: string;
  repository: string;
}

export interface DiscoveredRepository {
  fullName: string;
  cloneUrl: string;
  defaultBranch: string;
}

export interface RepositoryCatalog {
  listRepositories(): Promise<DiscoveredRepository[]>;
}

export interface ProjectRegistry {
  listProjects(): Project[];
  registerProject(project: Project): void;
}

function canonical(value: string): string {
  return value
    .replace(/^`|`$/g, "")
    .replace(/^git@[^:]+:/i, "")
    .replace(/^[a-z]+:\/\/[^/]+\//i, "")
    .replace(/\/$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
}

function distance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row++) {
    const next = [row];
    for (let column = 1; column <= right.length; column++) {
      next[column] = Math.min(
        next[column - 1] + 1,
        previous[column] + 1,
        previous[column - 1] + (left[row - 1] === right[column - 1] ? 0 : 1),
      );
    }
    previous = next;
  }
  return previous[right.length];
}

function score(hint: string, alias: string): number | null {
  if (hint === alias) return 0;
  const compactHint = hint.replace(/[^a-z0-9]/g, "");
  const compactAlias = alias.replace(/[^a-z0-9]/g, "");
  if (compactHint.length < 4) return null;
  if (compactAlias.startsWith(compactHint)) return 10;
  if (compactHint.length < 5) return null;
  const edits = distance(compactHint, compactAlias);
  return edits <= Math.min(2, Math.floor(compactHint.length / 4)) ? 20 + edits : null;
}

/** undefined: no hint; null: unresolved or ambiguous hint. */
export function resolveRepositoryFromText(
  text: string,
  candidates: RepositoryCandidate[],
): string | null | undefined {
  const hint = extractRepositoryHint(text);
  if (hint === undefined) return undefined;
  const matches = candidates.flatMap((candidate) => {
    const repository = canonical(candidate.repository);
    const aliases = [canonical(candidate.id), repository, repository.split("/").at(-1) ?? ""];
    const scores = aliases.map((alias) => score(hint, alias)).filter((value) => value !== null);
    return scores.length ? [{ id: candidate.id, score: Math.min(...scores) }] : [];
  });
  if (!matches.length) return null;
  matches.sort((left, right) => left.score - right.score);
  return matches.length > 1 && matches[0].score === matches[1].score ? null : matches[0].id;
}

export function extractRepositoryHint(text: string): string | undefined {
  const match = text.match(/(?:^|\n)[ \t]*(?:[-*][ \t]+)?repo[ \t]*:[ \t]*([^\s]+)/i);
  return match ? canonical(match[1]) : undefined;
}

export class RepositoryResolver {
  constructor(
    private readonly registry: ProjectRegistry,
    private readonly catalog?: RepositoryCatalog,
  ) {}

  async candidates(): Promise<string[]> {
    const projects = this.registry.listProjects();
    let repositories: DiscoveredRepository[] = [];
    if (this.catalog) {
      try {
        repositories = await this.catalog.listRepositories();
      } catch (error) {
        console.error("GitHub repository discovery failed", error);
      }
    }
    return [
      ...new Set([
        ...projects.map((project) => canonical(project.repository)),
        ...repositories.map((repository) => repository.fullName),
      ]),
    ].sort();
  }

  async resolve(text: string): Promise<string | null | undefined> {
    if (extractRepositoryHint(text) === undefined) return undefined;

    const projects = this.registry.listProjects();
    let repositories: DiscoveredRepository[] = [];
    if (this.catalog) {
      try {
        repositories = await this.catalog.listRepositories();
      } catch (error) {
        console.error("GitHub repository discovery failed", error);
      }
    }

    const unregistered = repositories.filter(
      (repository) =>
        !projects.some(
          (project) =>
            /github\.com/i.test(project.repository) &&
            canonical(project.repository) === canonical(repository.cloneUrl),
        ),
    );
    const selected = resolveRepositoryFromText(text, [
      ...projects,
      ...unregistered.map((repository) => ({
        id: repository.fullName,
        repository: repository.cloneUrl,
      })),
    ]);
    if (selected == null) return selected;
    const discovered = unregistered.find((repository) => repository.fullName === selected);
    if (!discovered) return selected;

    const baseId = discovered.fullName.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
    const id = projects.some((project) => project.id === baseId)
      ? `${baseId}-${createHash("sha256").update(discovered.fullName).digest("hex").slice(0, 8)}`
      : baseId;
    const project: Project = {
      id,
      repository: discovered.cloneUrl,
      baseBranch: discovered.defaultBranch,
      recipePath: "overlord.yaml",
      maxConcurrentRuns: 1,
      publishPullRequest: true,
    };
    this.registry.registerProject(project);
    return project.id;
  }
}
