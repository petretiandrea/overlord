import { createHash } from "node:crypto";
import type { EnvironmentBlueprint } from "@overlord/core/domain";

type Buildable = Pick<EnvironmentBlueprint, "base" | "initialize">;

/** Derived image: base toolchain, a shared cache directory, then the administrator's setup steps. */
export function blueprintDockerfile(blueprint: Buildable): string {
  return [
    `FROM ${blueprint.base}`,
    "USER root",
    "RUN mkdir -p /cache && chmod 1777 /cache",
    ...blueprint.initialize.map((step) => `RUN ${JSON.stringify(["sh", "-c", step])}`),
    "",
  ].join("\n");
}

/** Content-addressed: a changed base or step yields a new tag, so stale images are never reused. */
export function blueprintTag(blueprint: Buildable): string {
  const hash = createHash("sha256").update(blueprintDockerfile(blueprint)).digest("hex");
  return `overlord-blueprint:${hash.slice(0, 12)}`;
}

/** The cache volume of one owner's environments built from the image `tag`. */
export function cacheVolumeName(owner: string, tag: string): string {
  const key = `${owner}:${tag}`;
  return `overlord-cache-${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
}

/** Package-manager caches pointed at the shared /cache volume. */
const cacheEnvironment = {
  NPM_CONFIG_CACHE: "/cache/npm",
  npm_config_store_dir: "/cache/pnpm",
  YARN_CACHE_FOLDER: "/cache/yarn",
  PIP_CACHE_DIR: "/cache/pip",
  UV_CACHE_DIR: "/cache/uv",
  GOMODCACHE: "/cache/go-mod",
  GOCACHE: "/cache/go-build",
  CARGO_HOME: "/cache/cargo",
  GRADLE_USER_HOME: "/cache/gradle",
  MAVEN_OPTS: "-Dmaven.repo.local=/cache/maven",
};

/**
 * Extra `docker create` arguments: the blueprint env and, with cache, the shared volume.
 * The volume is keyed by owner and image, so environments with one toolchain share it.
 */
export function blueprintCreateArguments(
  owner: string,
  blueprint: Pick<EnvironmentBlueprint, "base" | "initialize" | "env" | "cache">,
): string[] {
  const env = { ...(blueprint.cache ? cacheEnvironment : {}), ...blueprint.env };
  const args = Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
  if (blueprint.cache) {
    const volume = cacheVolumeName(owner, blueprintTag(blueprint));
    args.push("--mount", `type=volume,src=${volume},dst=/cache`);
  }
  return args;
}
