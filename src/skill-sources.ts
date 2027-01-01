import { parse } from "yaml";
import {
  RegistryError,
  validateEntity,
  type RegistrySkill,
  type RegistrySkillFile,
} from "@overlord/core/domain";

/**
 * Importing skills from a GitHub repository or a marketplace (a repository with `.claude-plugin/marketplace.json`).
 * Only public files are read, over HTTPS from two fixed GitHub hosts, never with git and never from the
 * environment of an agent. Everything comes in as a draft: a person reads it and activates it.
 */

export class SourceError extends Error {
  constructor(
    readonly code: "invalid_source" | "unavailable" | "too_large",
    message: string,
  ) {
    super(message);
    this.name = "SourceError";
  }
}

/** A source the owner named is invalid (422), or GitHub could not serve it (502). */
export const sourceErrorStatus = (error: Error) =>
  error instanceof SourceError ? (error.code === "invalid_source" ? 422 : 502) : undefined;

export interface Source {
  repo: string;
  /** A branch, tag or commit; undefined means the default branch. */
  ref?: string;
}

const REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

/** `owner/repo`, `owner/repo@ref` or a github.com URL (`/tree/<ref>` is read, a path below it is ignored). */
export function parseSource(input: string): Source {
  const text = input.trim();
  let repo: string;
  let ref: string | undefined;
  const url =
    /^https:\/\/github\.com\/([^/\s]+)\/([^/\s#?]+?)(?:\.git)?(?:\/tree\/([^\s#?]+?))?\/?$/.exec(
      text,
    );
  if (url) {
    repo = `${url[1]}/${url[2]}`;
    // A path below the ref cannot be told from a ref with slashes, so the first segment is the ref.
    ref = url[3]?.split("/")[0];
  } else {
    const at = text.indexOf("@");
    repo = at === -1 ? text : text.slice(0, at);
    ref = at === -1 ? undefined : text.slice(at + 1);
  }
  if (!REPO.test(repo) || (ref !== undefined && !REF.test(ref)) || ref?.includes(".."))
    throw new SourceError(
      "invalid_source",
      "Use owner/repo, owner/repo@ref or a https://github.com/owner/repo URL",
    );
  return { repo, ...(ref && { ref }) };
}

export const sourceKey = (source: Source) =>
  source.ref ? `${source.repo}@${source.ref}` : source.repo;

/** What the importer needs from GitHub; tests give it a fake, production fetches public files. */
export interface GithubFiles {
  /** Resolves the ref (the default branch when none) to a commit and lists every file path at it. */
  tree(source: Source): Promise<{ commit: string; ref: string; paths: string[] }>;
  /** The text of one file at a commit. */
  file(repo: string, commit: string, path: string): Promise<string>;
}

const MAX_FILE_CHARS = 300_000;
const MAX_TREE_PATHS = 20_000;

export function fetchGithubFiles(fetchImpl: typeof fetch = fetch): GithubFiles {
  const get = async (url: string, accept: string) => {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        headers: { Accept: accept, "User-Agent": "overlord-skill-import" },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new SourceError("unavailable", "GitHub could not be reached");
    }
    if (response.status === 404)
      throw new SourceError(
        "unavailable",
        "Repository, ref or file not found (public repositories only)",
      );
    if (response.status === 403 || response.status === 429)
      throw new SourceError("unavailable", "GitHub is rate limiting this server; try again later");
    if (!response.ok) throw new SourceError("unavailable", `GitHub answered ${response.status}`);
    return response;
  };
  const json = async (path: string) =>
    (await (
      await get("https://api.github.com" + path, "application/vnd.github+json")
    ).json()) as Record<string, unknown>;
  return {
    async tree(source) {
      const ref = source.ref ?? String((await json(`/repos/${source.repo}`)).default_branch ?? "");
      if (!REF.test(ref)) throw new SourceError("unavailable", "Cannot resolve the default branch");
      const commit = await json(`/repos/${source.repo}/commits/${encodeURIComponent(ref)}`);
      const sha = String(commit.sha ?? "");
      const treeSha = String(
        ((commit.commit as Record<string, unknown> | undefined)?.tree as { sha?: string })?.sha ??
          "",
      );
      if (!/^[0-9a-f]{40}$/.test(sha) || !/^[0-9a-f]{40}$/.test(treeSha))
        throw new SourceError("unavailable", "Unexpected answer from GitHub");
      const tree = await json(`/repos/${source.repo}/git/trees/${treeSha}?recursive=1`);
      const entries = Array.isArray(tree.tree)
        ? (tree.tree as { path?: string; type?: string }[])
        : [];
      if (tree.truncated || entries.length > MAX_TREE_PATHS)
        throw new SourceError("too_large", "The repository is too large to browse");
      return {
        commit: sha,
        ref,
        paths: entries.filter((e) => e.type === "blob" && e.path).map((e) => e.path as string),
      };
    },
    async file(repo, commit, path) {
      const url = `https://raw.githubusercontent.com/${repo}/${commit}/${path
        .split("/")
        .map(encodeURIComponent)
        .join("/")}`;
      const text = await (await get(url, "text/plain")).text();
      if (text.length > MAX_FILE_CHARS)
        throw new SourceError("too_large", `${path} is too large to import`);
      return text;
    },
  };
}

export interface CatalogSkill {
  /** The skill's directory in the repository. */
  path: string;
  /** The registry id it would get without a prefix. */
  id: string;
  name: string;
  description: string;
  /** Text files next to SKILL.md that would be imported with it. */
  files: string[];
  /** Files that are not text references (scripts, agent manifests); they are not imported. */
  ignored: string[];
  /** Files among `ignored` that SKILL.md refers to: the skill arrives incomplete without them. */
  missing: string[];
}

export interface CatalogPlugin {
  name: string;
  description?: string;
  skills: CatalogSkill[];
}

export interface Catalog {
  repo: string;
  ref: string;
  commit: string;
  plugins: CatalogPlugin[];
  /** Marketplace plugins that live in another repository: add that repository as a source. */
  external: { name: string; repo: string }[];
  /** Skills that could not be read, with the reason. */
  skipped: { path: string; reason: string }[];
}

const COMPANION = /\.(md|txt)$/;
const MAX_COMPANION_DEPTH = 3;
const MAX_COMPANIONS = 30;

/** "./skills/x/" → "skills/x"; undefined when the path escapes the repository. */
function relative(path: string): string | undefined {
  const parts = path.split("/").filter((part) => part && part !== ".");
  return parts.includes("..") ? undefined : parts.join("/");
}

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[-.]+$/g, "")
    .slice(0, 64);

function frontmatter(text: string): { data: Record<string, unknown>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) return { data: {}, body: text };
  try {
    const data = parse(match[1]);
    return {
      data: data && typeof data === "object" ? (data as Record<string, unknown>) : {},
      body: match[2],
    };
  } catch {
    return { data: {}, body: text };
  }
}

const jsonOf = (text: string): Record<string, unknown> | undefined => {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
};

interface PluginPlan {
  name: string;
  description?: string;
  dirs: string[];
}

/** Which skill directories a repository offers: its marketplace plugins, a single plugin, or every SKILL.md. */
async function plan(
  github: GithubFiles,
  source: { repo: string; commit: string; paths: string[] },
): Promise<{ plugins: PluginPlan[]; external: Catalog["external"] }> {
  const all = new Set(source.paths);
  const skillDirs = (prefix: string) =>
    source.paths
      .filter((path) => path.endsWith("/SKILL.md") || path === "SKILL.md")
      .map((path) => path.slice(0, -"SKILL.md".length).replace(/\/$/, ""))
      .filter((dir) => (prefix ? dir === prefix || dir.startsWith(prefix + "/") : true));
  const declared = (value: unknown, root: string): string[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    return value
      .map((item) => (typeof item === "string" ? relative(root + "/" + item) : undefined))
      .filter(
        (dir): dir is string => dir !== undefined && all.has(dir ? dir + "/SKILL.md" : "SKILL.md"),
      );
  };
  const read = async (path: string) =>
    all.has(path) ? jsonOf(await github.file(source.repo, source.commit, path)) : undefined;

  const marketplace = await read(".claude-plugin/marketplace.json");
  const external: Catalog["external"] = [];
  const plugins: PluginPlan[] = [];
  if (marketplace && Array.isArray(marketplace.plugins)) {
    for (const entry of marketplace.plugins as Record<string, unknown>[]) {
      const name = typeof entry?.name === "string" ? entry.name : undefined;
      if (!name) continue;
      const src = entry.source;
      if (typeof src !== "string") {
        const repo = (src as Record<string, unknown> | undefined)?.repo;
        if (typeof repo === "string" && REPO.test(repo)) external.push({ name, repo });
        continue;
      }
      const root = relative(src);
      if (root === undefined) continue;
      const manifest = await read((root ? root + "/" : "") + ".claude-plugin/plugin.json");
      const dirs =
        declared(entry.skills, root) ??
        declared(manifest?.skills, root) ??
        skillDirs(root ? root + "/skills" : "skills");
      plugins.push({
        name,
        ...(typeof entry.description === "string" && { description: entry.description }),
        dirs: [...new Set(dirs)],
      });
    }
  } else {
    const manifest = await read(".claude-plugin/plugin.json");
    const dirs = declared(manifest?.skills, "") ?? skillDirs("");
    plugins.push({
      name: typeof manifest?.name === "string" ? manifest.name : source.repo,
      ...(typeof manifest?.description === "string" && { description: manifest.description }),
      dirs: [...new Set(dirs)],
    });
  }
  return { plugins: plugins.filter((plugin) => plugin.dirs.length), external };
}

/** Companion text files of a skill directory, and the files that are not imported. */
function companions(paths: readonly string[], dir: string) {
  const prefix = dir ? dir + "/" : "";
  const below = paths
    .filter((path) => path.startsWith(prefix) && path !== prefix + "SKILL.md")
    .map((path) => path.slice(prefix.length));
  const isFile = (path: string) =>
    COMPANION.test(path) &&
    path.split("/").length <= MAX_COMPANION_DEPTH &&
    !path.split("/").some((part) => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part)) &&
    !/^agents\//.test(path);
  const files = below.filter(isFile).slice(0, MAX_COMPANIONS);
  return { files, ignored: below.filter((path) => !files.includes(path)) };
}

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The files of `ignored` that a text names, by their path or as the folder they are in. */
function referenced(text: string, ignored: readonly string[]): string[] {
  const names = (pattern: string) => new RegExp(`(?<![A-Za-z0-9_-])${pattern}`).test(text);
  return ignored.filter((path) => {
    const folder = path.slice(0, path.lastIndexOf("/") + 1);
    // "scripts/" alone refers to every file of the folder; "scripts/other.sh" only to that one.
    return (
      names(literal(path) + "(?![A-Za-z0-9_-])") ||
      (folder !== "" && names(literal(folder) + "(?![A-Za-z0-9_-])"))
    );
  });
}

async function inBatches<T, R>(items: readonly T[], size: number, run: (item: T) => Promise<R>) {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size)
    out.push(...(await Promise.all(items.slice(i, i + size).map(run))));
  return out;
}

/** What a repository offers, grouped by marketplace plugin, read at one commit. */
export async function catalogOf(github: GithubFiles, source: Source): Promise<Catalog> {
  const tree = await github.tree(source);
  const { plugins, external } = await plan(github, { repo: source.repo, ...tree });
  const skipped: Catalog["skipped"] = [];
  const result: CatalogPlugin[] = [];
  for (const entry of plugins) {
    const skills = await inBatches(
      entry.dirs,
      6,
      async (dir): Promise<CatalogSkill | undefined> => {
        try {
          const text = await github.file(
            source.repo,
            tree.commit,
            (dir ? dir + "/" : "") + "SKILL.md",
          );
          const { data } = frontmatter(text);
          const name =
            typeof data.name === "string" && data.name.trim()
              ? data.name.trim()
              : dir.split("/").pop() || source.repo;
          const description = typeof data.description === "string" ? data.description.trim() : "";
          if (!description) throw new Error("SKILL.md has no description");
          const found = companions(tree.paths, dir);
          const missing = referenced(text, found.ignored);
          return { path: dir, id: slug(name), name, description, ...found, missing };
        } catch (error) {
          skipped.push({
            path: dir,
            reason: error instanceof Error ? error.message : "Unreadable",
          });
          return undefined;
        }
      },
    );
    result.push({
      name: entry.name,
      ...(entry.description && { description: entry.description }),
      skills: skills.filter((skill): skill is CatalogSkill => skill !== undefined),
    });
  }
  return {
    repo: source.repo,
    ref: tree.ref,
    commit: tree.commit,
    plugins: result,
    external,
    skipped,
  };
}

export interface InstallRequest {
  source: Source;
  /** Skill directories from the catalog. */
  paths: string[];
  /** Put in front of every id, to keep two repositories' skills with the same name apart. */
  prefix?: string;
}

export interface InstallResult {
  /** `missing`: files the skill refers to that were not imported. */
  created: { id: string; version: number; path: string; missing?: string[] }[];
  failed: { path: string; reason: string }[];
}

interface SkillStore {
  create(input: unknown): { id: string; version: number };
  get(kind: "skill", id: string): RegistrySkill | undefined;
}

/**
 * Installs chosen skills as drafts of the registry, each with the commit it was read at. A skill whose id is taken
 * by a different one (another repository or one written by hand) is not overwritten: it fails and says to use a
 * prefix. Installing the same skill again from the same repository adds its next version.
 */
export async function installSkills(
  github: GithubFiles,
  registry: SkillStore,
  request: InstallRequest,
): Promise<InstallResult> {
  if (!request.paths.length || request.paths.length > 50)
    throw new RegistryError("invalid", "Choose 1 to 50 skills");
  if (request.prefix !== undefined && !/^[a-z0-9][a-z0-9._-]{0,30}$/.test(request.prefix))
    throw new RegistryError("invalid", "Invalid prefix");
  const catalog = await catalogOf(github, request.source);
  const offered = new Map(
    catalog.plugins.flatMap((p) => p.skills).map((skill) => [skill.path, skill]),
  );
  const result: InstallResult = { created: [], failed: [] };
  for (const path of request.paths) {
    try {
      const skill = offered.get(path);
      if (!skill) throw new Error("Not a skill of this repository");
      const id = (request.prefix ? request.prefix + "-" : "") + skill.id;
      const existing = registry.get("skill", id);
      if (existing && existing.source?.repo !== catalog.repo)
        throw new Error(`The id ${id} is used by another skill: install it with a prefix`);
      const text = await github.file(
        catalog.repo,
        catalog.commit,
        (path ? path + "/" : "") + "SKILL.md",
      );
      const files: RegistrySkillFile[] = [];
      for (const file of skill.files)
        files.push({
          path: file,
          content: await github.file(catalog.repo, catalog.commit, (path ? path + "/" : "") + file),
        });
      const definition = {
        kind: "skill",
        id,
        name: skill.name,
        description: skill.description.slice(0, 1000),
        body: frontmatter(text).body.trim(),
        ...(files.length && { files }),
        source: { repo: catalog.repo, ref: catalog.ref, commit: catalog.commit, path },
      };
      validateEntity(definition);
      const created = registry.create(definition);
      // The companion files can refer to scripts too, so they are read along with SKILL.md.
      const missing = referenced(
        [text, ...files.map((file) => file.content)].join("\n"),
        skill.ignored,
      );
      result.created.push({
        id: created.id,
        version: created.version,
        path,
        ...(missing.length && { missing }),
      });
    } catch (error) {
      result.failed.push({
        path,
        reason: error instanceof Error ? error.message : "Could not import",
      });
    }
  }
  return result;
}
