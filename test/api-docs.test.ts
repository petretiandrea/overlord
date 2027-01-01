import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { providerPlugins } from "../src/provider-plugins.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { createOrchestrationIntegration } from "../src/orchestration.js";
import { repositoryTools } from "../src/repository-tools.js";
import { createHttp } from "../src/wiring/http.js";
import { wireWork } from "../src/wiring/work.js";
import { config } from "./fixtures/orchestration.js";

/** Stands for a dependency that mounting the routes must not need. */
const unused = {} as never;

/** What turns on the routes that exist only when something is configured. */
const environment: Record<string, string> = {
  OVERLORD_API_TOKEN: "token",
  OVERLORD_OIDC_ISSUER: "https://issuer.example",
  OVERLORD_OIDC_CLIENT_ID: "overlord",
  OVERLORD_OIDC_REDIRECT_URL: "https://overlord.example/auth/callback",
  OVERLORD_OIDC_ALLOWED_EMAILS: "owner@example.com",
};

interface Layer {
  route?: { path: string; methods: Record<string, boolean> };
  /** True for a middleware mounted at the root. */
  slash?: boolean;
  handle: { stack?: Layer[] };
}

function routesOf(stack: Layer[]): string[] {
  return stack.flatMap(({ route, slash, handle }) => {
    if (route)
      return Object.keys(route.methods).map(
        (method) => `${method === "_all" ? "ALL" : method.toUpperCase()} ${route.path}`,
      );
    if (!handle.stack) return [];
    assert.ok(slash, "a router mounted under a prefix: teach this test to add the prefix");
    return routesOf(handle.stack);
  });
}

/** Every route of the server as `main.ts` composes it, with everything configured. */
async function registeredRoutes(): Promise<string[]> {
  const dataDir = await mkdtemp(join(tmpdir(), "overlord-api-docs-"));
  const saved = { ...process.env };
  Object.assign(process.env, environment);
  delete process.env.OVERLORD_EXECUTION_PORT;
  try {
    const providers = providerPlugins({
      githubAuth: unused,
      dataDir,
      linearStore: { installedOrganizations: () => [] } as never,
    }).reduce((registry, provider) => registry.register(provider), new ProviderRegistry());
    const { route: workRoute } = wireWork({
      storage: { stores: {} } as never,
      settings: {} as never,
      compute: {} as never,
      resources: unused,
      scheduler: unused,
      githubAuth: unused,
      planView: unused,
      publishers: new Map(),
    });
    const { server, close } = await createHttp({
      storage: { stores: {} } as never,
      settings: {} as never,
      workRoute,
      work: unused,
      commands: unused,
      planView: unused,
      gate: unused,
      scheduler: unused,
      catalog: unused,
      orchestration: createOrchestrationIntegration(unused, config()),
      tools: repositoryTools({ stores: unused, repositories: unused, url: () => "" }),
      runtimes: unused,
      githubAuth: unused,
      knowledge: unused,
      providers,
      providerHost: { secret: () => "secret" } as never,
      reconciliation: unused,
    });
    const app = server.listeners("request")[0] as unknown as { router: { stack: Layer[] } };
    const routes = routesOf(app.router.stack);
    await close();
    return routes;
  } finally {
    process.env = saved;
    await rm(dataDir, { recursive: true, force: true });
  }
}

/** Code spans of the form `METHOD /path`; methods that share a path are written `GET/PUT /path`. */
function documentedRoutes(markdown: string): string[] {
  const method = "(?:GET|POST|PUT|PATCH|DELETE|ALL)";
  const span = new RegExp(`\`(${method}(?:/${method})*) (/[^\\s\`?]*)[^\`]*\``, "g");
  return [...markdown.matchAll(span)].flatMap(([, methods, path]) =>
    methods!.split("/").map((name) => `${name} ${path}`),
  );
}

/** Whether `route` is this registered one; a parameter's name is not part of it. */
const same = (registered: string, route: string) =>
  registered.replace(/:\w+/g, ":") === route.replace(/:\w+/g, ":");

/** A documented route may also spell out a parameter, as in `GET /registry/agents`. */
const serves = (registered: string, route: string) =>
  new RegExp(
    `^${registered.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/:\w+/g, "[^/]+")}$`,
  ).test(route);

test("docs/manual/api.md lists every registered route, and no other", async () => {
  const registered = await registeredRoutes();
  const documented = documentedRoutes(
    await readFile(join(import.meta.dirname, "..", "docs", "manual", "api.md"), "utf8"),
  );
  assert.deepEqual(
    registered.filter((route) => !documented.some((entry) => same(route, entry))).sort(),
    [],
    "routes missing from docs/manual/api.md",
  );
  assert.deepEqual(
    documented.filter((entry) => !registered.some((route) => serves(route, entry))),
    [],
    "docs/manual/api.md names unknown routes",
  );
});
