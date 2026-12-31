import type { EnvironmentBlueprint } from "@overlord/core/domain";

export type Language = "go" | "node" | "python";
export interface DetectedToolchain {
  language: Language;
  /** Version the repository asks for, when its files say so (informational). */
  version?: string;
  /** Which file decided it, in plain words. */
  evidence: string;
}

/** Reads one file of a repository; null when it does not exist. */
export type ReadRepositoryFile = (path: string) => Promise<string | null>;

const major = (value: string | undefined) => value?.match(/\d+(?:\.\d+){0,2}/)?.[0];

/**
 * Which toolchains a repository asks for, from well-known version files only. Nothing in the
 * repository is executed or trusted as a command: a file can only pick one of the presets below.
 */
export async function detectToolchains(read: ReadRepositoryFile): Promise<DetectedToolchain[]> {
  const found: DetectedToolchain[] = [];
  const file = async (path: string) => {
    try {
      return await read(path);
    } catch {
      return null;
    }
  };

  const goMod = await file("go.mod");
  if (goMod !== null) {
    found.push({
      language: "go",
      version: major(/^go\s+(\S+)/m.exec(goMod)?.[1]),
      evidence: "go.mod",
    });
  } else {
    const goVersion = await file(".go-version");
    if (goVersion !== null)
      found.push({ language: "go", version: major(goVersion), evidence: ".go-version" });
  }

  const packageJson = await file("package.json");
  if (packageJson !== null) {
    let engines: string | undefined;
    try {
      engines = (JSON.parse(packageJson) as { engines?: { node?: string } }).engines?.node;
    } catch {
      // A broken package.json still means "a Node project".
    }
    found.push({ language: "node", version: major(engines), evidence: "package.json" });
  } else {
    const nvmrc = (await file(".nvmrc")) ?? (await file(".node-version"));
    if (nvmrc !== null) found.push({ language: "node", version: major(nvmrc), evidence: ".nvmrc" });
  }

  const pythonVersion = await file(".python-version");
  const pyproject = pythonVersion === null ? await file("pyproject.toml") : null;
  const requirements =
    pythonVersion === null && pyproject === null ? await file("requirements.txt") : null;
  if (pythonVersion !== null)
    found.push({ language: "python", version: major(pythonVersion), evidence: ".python-version" });
  else if (pyproject !== null)
    found.push({
      language: "python",
      version: major(/requires-python\s*=\s*"[^"\d]*([\d.]+)/.exec(pyproject)?.[1]),
      evidence: "pyproject.toml",
    });
  else if (requirements !== null) found.push({ language: "python", evidence: "requirements.txt" });

  return found;
}

/**
 * Install steps per toolchain. Fixed on purpose: detection selects among these and never builds
 * a command from repository content.
 * - node: already in the bundled base image.
 * - go: one recent Go; a go.mod asking for a newer one is served by Go's own toolchain download
 *   (GOTOOLCHAIN=auto, the default), cached in the shared /cache volume.
 * - python: Debian's python3 with pip and venv.
 */
const presets: Record<Language, string[]> = {
  node: [],
  go: [
    "apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*",
    "curl -fsSL https://go.dev/dl/go1.24.0.linux-$(dpkg --print-architecture).tar.gz | tar -C /usr/local -xz && ln -sf /usr/local/go/bin/go /usr/local/bin/go && ln -sf /usr/local/go/bin/gofmt /usr/local/bin/gofmt",
  ],
  python: [
    "apt-get update && apt-get install -y python3 python3-pip python3-venv && rm -rf /var/lib/apt/lists/*",
  ],
};

export const toolchainPreset = (language: Language): readonly string[] => presets[language];

/**
 * The environment's blueprint plus the install steps of each detected toolchain. Steps already
 * present are not added twice, so an environment that installs Go itself is left alone.
 */
export function withToolchains(
  blueprint: EnvironmentBlueprint,
  toolchains: readonly DetectedToolchain[],
): EnvironmentBlueprint {
  const initialize = [...blueprint.initialize];
  for (const toolchain of toolchains)
    for (const step of presets[toolchain.language])
      if (!initialize.includes(step)) initialize.push(step);
  return initialize.length === blueprint.initialize.length
    ? blueprint
    : { ...blueprint, initialize };
}

/** An image reference without its tag or digest. */
const repositoryOf = (image: string) => image.replace(/@.*$/, "").replace(/:[^/:]*$/, "");

/**
 * For backends that never install (Kubernetes): the published variant of the agent image that
 * already carries the detected toolchains (`-go`, `-python`, `-go-python`). Any tag of the agent
 * image counts, since such environments follow the controller's release; an image of the
 * administrator's own is left alone.
 */
export function withToolchainVariant(
  blueprint: EnvironmentBlueprint,
  toolchains: readonly DetectedToolchain[],
  agentImage: string,
): EnvironmentBlueprint {
  if (repositoryOf(blueprint.base) !== repositoryOf(agentImage)) return blueprint;
  const suffix = (["go", "python"] as const)
    .filter((language) => toolchains.some((toolchain) => toolchain.language === language))
    .map((language) => `-${language}`)
    .join("");
  return suffix ? { ...blueprint, base: `${agentImage}${suffix}` } : blueprint;
}

/**
 * `owner/name` of the GitHub repositories a request points at, first three. Free text only counts
 * when it holds a github.com URL (a bare `word/word` is usually a path or a branch); explicit
 * repository hints may also be written `owner/name`.
 */
export function repositoriesIn(text: readonly string[], hints: readonly string[] = []): string[] {
  const found: string[] = [];
  const add = (slug: string) => {
    if (
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(slug) &&
      slug.split("/").every((part) => part !== "." && part !== "..") &&
      !found.some((entry) => entry.toLowerCase() === slug.toLowerCase())
    )
      found.push(slug);
  };
  const url =
    /(?:https?:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?=[/#?\s)\]>"']|$)/g;
  for (const value of [...hints, ...text]) for (const match of value.matchAll(url)) add(match[1]);
  for (const hint of hints) add(hint.trim().replace(/\.git$/, ""));
  return found.slice(0, 3);
}

/** Reads repository files through the GitHub contents API with a read-only token. */
export function githubFileReader(
  repository: string,
  token: string,
  request: typeof fetch = fetch,
): ReadRepositoryFile {
  return async (path) => {
    const response = await request(
      `https://api.github.com/repos/${repository}/contents/${path
        .split("/")
        .map(encodeURIComponent)
        .join("/")}`,
      {
        headers: {
          accept: "application/vnd.github.raw+json",
          authorization: `Bearer ${token}`,
          "x-github-api-version": "2022-11-28",
        },
        signal: AbortSignal.timeout(15000),
      },
    );
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`GitHub contents ${response.status}`);
    return (await response.text()).slice(0, 200_000);
  };
}

/**
 * Detector backed by a read-only GitHub token per repository. A repository the App cannot see, or
 * a failing request, simply yields nothing: detection can only add to an environment.
 */
export function githubToolchainDetector(
  lease: (repository: string) => Promise<{ token: string } | null>,
  request: typeof fetch = fetch,
) {
  return async (repositories: string[]): Promise<DetectedToolchain[]> => {
    const found: DetectedToolchain[] = [];
    for (const repository of repositories) {
      try {
        const access = await lease(`https://github.com/${repository}`);
        if (!access) continue;
        for (const toolchain of await detectToolchains(
          githubFileReader(repository, access.token, request),
        ))
          if (!found.some((entry) => entry.language === toolchain.language)) found.push(toolchain);
      } catch {
        // Unreachable repository: nothing to add.
      }
    }
    return found;
  };
}
