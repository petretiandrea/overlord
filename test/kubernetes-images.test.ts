import assert from "node:assert/strict";
import test from "node:test";
import { EnvironmentError, type EnvironmentBlueprint } from "@overlord/core/domain";
import {
  KubernetesEnvironmentImages,
  type KubeApi,
  type SecretManifest,
} from "@overlord/kubernetes";
import type { EnvironmentImages } from "@overlord/core/application";

const blueprint = (base: string): EnvironmentBlueprint => ({
  base,
  initialize: [],
  setup: [],
  verify: [],
  timeoutMs: 1000,
  env: {},
  cache: false,
});
const signal = () => AbortSignal.timeout(5000);

interface Seen {
  method: string;
  url: string;
  authorization: string | null;
  accept: string | null;
}

/** A registry: answers per URL, remembers every request. */
function registry(answer: (request: Seen) => Response) {
  const seen: Seen[] = [];
  const request = (async (url: string | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const entry = {
      method: init?.method ?? "GET",
      url: String(url),
      authorization: headers.get("authorization"),
      accept: headers.get("accept"),
    };
    seen.push(entry);
    return answer(entry);
  }) as typeof fetch;
  return { seen, request };
}

const dockerConfig = (auths: Record<string, unknown>): SecretManifest => ({
  apiVersion: "v1",
  kind: "Secret",
  metadata: { name: "pull", labels: {} },
  type: "Opaque",
  data: { ".dockerconfigjson": Buffer.from(JSON.stringify({ auths })).toString("base64") },
});
const secretsApi = (secrets: Record<string, SecretManifest>) =>
  ({ getSecret: async (name: string) => secrets[name] }) as unknown as KubeApi;

test("check: an existing tag is ready, found by HEAD on the manifest with no build", async () => {
  const { seen, request } = registry(() => new Response(null, { status: 200 }));
  const images = new KubernetesEnvironmentImages({ api: secretsApi({}), fetch: request });
  const status = await images.check(blueprint("ghcr.io/acme/agent:1.2.3"), ["git"], signal());
  assert.deepEqual(status, { state: "ready", missing: [] });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, "HEAD");
  assert.equal(seen[0].url, "https://ghcr.io/v2/acme/agent/manifests/1.2.3");
  assert.match(seen[0].accept ?? "", /application\/vnd\.oci\.image\.index\.v1\+json/);
  assert.match(seen[0].accept ?? "", /application\/vnd\.docker\.distribution\.manifest\.v2\+json/);
});

test("check: a tag that does not exist is missing, before any Pod exists", async () => {
  const { request } = registry(() => new Response(null, { status: 404 }));
  const images = new KubernetesEnvironmentImages({ api: secretsApi({}), fetch: request });
  const status = await images.check(blueprint("ghcr.io/acme/agent:nope"), [], signal());
  assert.equal(status.state, "missing");
});

test("check: image references are resolved like the container runtime does", async () => {
  const urls: string[] = [];
  const { request } = registry((seen) => {
    urls.push(seen.url);
    return new Response(null, { status: 200 });
  });
  const images = new KubernetesEnvironmentImages({ api: secretsApi({}), fetch: request });
  for (const base of [
    "node:22",
    "acme/tool",
    "localhost:5000/team/img:v1",
    "ghcr.io/acme/agent@sha256:" + "a".repeat(64),
  ])
    await images.check(blueprint(base), [], signal());
  assert.deepEqual(urls, [
    "https://registry-1.docker.io/v2/library/node/manifests/22",
    "https://registry-1.docker.io/v2/acme/tool/manifests/latest",
    "https://localhost:5000/v2/team/img/manifests/v1",
    "https://ghcr.io/v2/acme/agent/manifests/sha256:" + "a".repeat(64),
  ]);
});

test("check: credentials come from the imagePullSecrets, with the bearer token dance", async () => {
  const basic = "Basic " + Buffer.from("bot:s3cret").toString("base64");
  const { seen, request } = registry((entry) => {
    if (entry.url.startsWith("https://auth.example/token")) {
      return entry.authorization === basic
        ? Response.json({ token: "tok-1" })
        : new Response(null, { status: 401 });
    }
    if (entry.authorization === "Bearer tok-1") return new Response(null, { status: 200 });
    return new Response(null, {
      status: 401,
      headers: {
        "www-authenticate":
          'Bearer realm="https://auth.example/token",service="reg",scope="repository:acme/private:pull"',
      },
    });
  });
  const images = new KubernetesEnvironmentImages({
    api: secretsApi({
      pull: dockerConfig({
        "registry.example": { auth: Buffer.from("bot:s3cret").toString("base64") },
      }),
    }),
    imagePullSecrets: ["pull"],
    fetch: request,
  });
  const status = await images.check(blueprint("registry.example/acme/private:1"), [], signal());
  assert.equal(status.state, "ready");
  const token = seen.find((entry) => entry.url.startsWith("https://auth.example/token"))!;
  assert.match(token.url, /service=reg/);
  assert.match(token.url, /scope=repository%3Aacme%2Fprivate%3Apull/);
});

test("check: username and password in the secret work as well, and only for their registry", async () => {
  const { seen, request } = registry(() => new Response(null, { status: 200 }));
  const images = new KubernetesEnvironmentImages({
    api: secretsApi({
      pull: dockerConfig({
        "registry.example": { username: "bot", password: "pw" },
        "other.example": { username: "x", password: "y" },
      }),
    }),
    imagePullSecrets: ["pull"],
    fetch: request,
  });
  await images.check(blueprint("registry.example/a/b:1"), [], signal());
  assert.equal(seen[0].authorization, "Basic " + Buffer.from("bot:pw").toString("base64"));
  await images.check(blueprint("ghcr.io/a/b:1"), [], signal());
  assert.equal(seen[1].authorization, null);
});

test("check: an unreachable or failing registry is an infrastructure error, not 'missing'", async () => {
  const failing = new KubernetesEnvironmentImages({
    api: secretsApi({}),
    fetch: registry(() => new Response(null, { status: 503 })).request,
  });
  await assert.rejects(
    failing.check(blueprint("ghcr.io/a/b:1"), [], signal()),
    (error) => error instanceof EnvironmentError && error.code === "infrastructure",
  );
  const down = new KubernetesEnvironmentImages({
    api: secretsApi({}),
    fetch: (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch,
  });
  await assert.rejects(
    down.check(blueprint("ghcr.io/a/b:1"), [], signal()),
    (error) => error instanceof EnvironmentError && error.code === "infrastructure",
  );
});

test("prepare builds nothing: it passes for an existing image and explains a missing one", async () => {
  const exists = registry(
    (entry) => new Response(null, { status: entry.url.includes("/ok/") ? 200 : 404 }),
  );
  const images: EnvironmentImages = new KubernetesEnvironmentImages({
    api: secretsApi({}),
    fetch: exists.request,
  });
  await images.prepare(blueprint("ghcr.io/ok/agent:1"), signal(), { refresh: true });
  assert.ok(
    exists.seen.every((entry) => entry.method === "HEAD"),
    "only HEAD requests",
  );
  await assert.rejects(
    images.prepare(blueprint("ghcr.io/gone/agent:1"), signal()),
    (error) =>
      error instanceof EnvironmentError &&
      error.code === "not_found" &&
      /ghcr\.io\/gone\/agent:1/.test(error.message),
  );
});

test("check and prepare look for this release's agent image, not the tag saved earlier", async () => {
  const { seen, request } = registry(() => new Response(null, { status: 200 }));
  const images = new KubernetesEnvironmentImages({
    api: secretsApi({}),
    fetch: request,
    agentImage: "ghcr.io/acme/overlord-agent:1.61.0",
  });
  await images.check(blueprint("ghcr.io/acme/overlord-agent:1.30.1-python"), [], signal());
  await images.prepare(blueprint("ghcr.io/acme/other:1"), signal());
  assert.deepEqual(
    seen.map((entry) => entry.url),
    [
      "https://ghcr.io/v2/acme/overlord-agent/manifests/1.61.0-python",
      "https://ghcr.io/v2/acme/other/manifests/1",
    ],
  );
});
