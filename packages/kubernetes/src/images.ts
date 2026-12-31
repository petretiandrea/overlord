import { EnvironmentError, type EnvironmentBlueprint } from "@overlord/core/domain";
import type { EnvironmentImages, ImageStatus } from "@overlord/core/application";
import type { KubeApi } from "./api.js";
import { followAgentImage } from "./agent-image.js";

export interface KubernetesImagesOptions {
  /** Only used to read the imagePullSecrets, so the check authenticates like the kubelet will. */
  api: Pick<KubeApi, "getSecret">;
  /** Same names the Pods get as imagePullSecrets (ADR 0007, 0008). */
  imagePullSecrets?: readonly string[];
  /** The agent image of this release, which environments on another tag of it follow. */
  agentImage?: string;
  fetch?: typeof fetch;
}

interface Reference {
  /** Host as written in credentials (`docker.io`, `ghcr.io`, `localhost:5000`). */
  host: string;
  /** Host to talk to. */
  endpoint: string;
  repository: string;
  reference: string;
}

const manifestTypes = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

/** Image reference to registry coordinates, with the container runtime's defaulting rules. */
export function parseImageReference(image: string): Reference {
  let rest = image;
  let reference = "latest";
  const at = rest.indexOf("@");
  if (at >= 0) {
    reference = rest.slice(at + 1);
    rest = rest.slice(0, at);
  } else {
    const colon = rest.lastIndexOf(":");
    if (colon > rest.lastIndexOf("/")) {
      reference = rest.slice(colon + 1);
      rest = rest.slice(0, colon);
    }
  }
  const slash = rest.indexOf("/");
  const first = slash < 0 ? "" : rest.slice(0, slash);
  const explicit = first.includes(".") || first.includes(":") || first === "localhost";
  let host = explicit ? first : "docker.io";
  let repository = explicit ? rest.slice(slash + 1) : rest;
  if (host === "docker.io" && !repository.includes("/")) repository = `library/${repository}`;
  if (!repository || !reference)
    throw new EnvironmentError("policy_denied", `Invalid image reference: ${image}`);
  if (host === "index.docker.io") host = "docker.io";
  return {
    host,
    endpoint: host === "docker.io" ? "registry-1.docker.io" : host,
    repository,
    reference,
  };
}

const hostOfKey = (key: string) => {
  const host = key.replace(/^https?:\/\//, "").split("/")[0];
  return host === "index.docker.io" || host === "registry-1.docker.io" ? "docker.io" : host;
};

/**
 * Read-only image port of the Kubernetes backend (ADR 0007, 0008). Images are ready-made and tags are
 * immutable, so existence is one HEAD on the manifest and `prepare` never builds anything.
 */
export class KubernetesEnvironmentImages implements EnvironmentImages {
  private readonly request: typeof fetch;
  constructor(private readonly options: KubernetesImagesOptions) {
    this.request = options.fetch ?? fetch;
  }

  /** The agent's tools cannot be probed without a Pod: a present image counts as complete. */
  async check(
    blueprint: EnvironmentBlueprint,
    _tools: readonly string[],
    signal: AbortSignal,
  ): Promise<ImageStatus> {
    return {
      state: (await this.exists(this.image(blueprint), signal)) ? "ready" : "missing",
      missing: [],
    };
  }

  async prepare(blueprint: EnvironmentBlueprint, signal: AbortSignal): Promise<void> {
    const image = this.image(blueprint);
    if (!(await this.exists(image, signal)))
      throw new EnvironmentError(
        "not_found",
        `Image ${image} not found in its registry: Kubernetes environments never build images, publish it or point \`base\` at an existing one.`,
      );
  }

  private image(blueprint: EnvironmentBlueprint): string {
    return followAgentImage(blueprint.base, this.options.agentImage);
  }

  private async exists(image: string, signal: AbortSignal): Promise<boolean> {
    const target = parseImageReference(image);
    const url = `https://${target.endpoint}/v2/${target.repository}/manifests/${target.reference}`;
    const basic = await this.credentials(target.host, signal);
    try {
      let response = await this.head(url, basic, signal);
      if (response.status === 401) {
        const token = await this.token(response.headers.get("www-authenticate"), basic, signal);
        if (token) response = await this.head(url, `Bearer ${token}`, signal);
      }
      if (response.status === 200) return true;
      // An unauthorized pull is also "not pullable": say so rather than pretend it is missing.
      if (response.status === 404) return false;
      throw new EnvironmentError(
        "infrastructure",
        `Registry ${target.host} answered ${response.status} checking ${image}`,
      );
    } catch (error) {
      if (signal.aborted || error instanceof EnvironmentError) throw error;
      throw new EnvironmentError("infrastructure", `Registry ${target.host} is not reachable`);
    }
  }

  private head(url: string, authorization: string | undefined, signal: AbortSignal) {
    return this.request(url, {
      method: "HEAD",
      signal,
      headers: { accept: manifestTypes, ...(authorization ? { authorization } : {}) },
    });
  }

  /** `Basic …` from the first imagePullSecret that has an entry for this registry. */
  private async credentials(host: string, signal: AbortSignal): Promise<string | undefined> {
    for (const name of this.options.imagePullSecrets ?? []) {
      const secret = await this.options.api.getSecret(name, signal);
      const encoded = secret?.data?.[".dockerconfigjson"];
      if (!encoded) continue;
      let auths: Record<string, { auth?: string; username?: string; password?: string }>;
      try {
        auths =
          (JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as { auths?: never })
            .auths ?? {};
      } catch {
        continue;
      }
      for (const [key, entry] of Object.entries(auths)) {
        if (hostOfKey(key) !== host) continue;
        if (entry.auth) return `Basic ${entry.auth}`;
        if (entry.username !== undefined)
          return `Basic ${Buffer.from(`${entry.username}:${entry.password ?? ""}`).toString("base64")}`;
      }
    }
    return undefined;
  }

  /** Bearer token for a `WWW-Authenticate: Bearer realm=…` challenge (anonymous or with Basic). */
  private async token(
    challenge: string | null,
    basic: string | undefined,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (!challenge || !/^bearer /i.test(challenge)) return undefined;
    const params = Object.fromEntries(
      [...challenge.matchAll(/(\w+)="([^"]*)"/g)].map((match) => [match[1], match[2]]),
    );
    if (!params.realm) return undefined;
    const url = new URL(params.realm);
    for (const key of ["service", "scope"]) if (params[key]) url.searchParams.set(key, params[key]);
    const response = await this.request(url, {
      signal,
      headers: basic ? { authorization: basic } : {},
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { token?: string; access_token?: string };
    return body.token ?? body.access_token;
  }
}
