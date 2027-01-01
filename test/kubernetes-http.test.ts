import assert from "node:assert/strict";
import test from "node:test";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { HttpKubeApi, KubeError, buildPod } from "@overlord/kubernetes";

async function server(
  handler: (request: IncomingMessage, body: string) => { status: number; body?: unknown },
  onSocket?: (socket: import("ws").WebSocket, request: IncomingMessage) => void,
) {
  const requests: {
    method: string;
    url: string;
    body: string;
    headers: IncomingMessage["headers"];
  }[] = [];
  const http = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      requests.push({ method: request.method!, url: request.url!, body, headers: request.headers });
      const result = handler(request, body);
      response.writeHead(result.status, { "content-type": "application/json" });
      response.end(JSON.stringify(result.body ?? {}));
    });
  });
  const sockets = new WebSocketServer({
    server: http,
    handleProtocols: (set) => (set.has("v5.channel.k8s.io") ? "v5.channel.k8s.io" : false),
  });
  sockets.on("connection", (socket, request) => onSocket?.(socket, request));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  return {
    requests,
    api: new HttpKubeApi({ server: url, token: "tkn", namespace: "agents" }),
    close: () => {
      sockets.close();
      http.closeAllConnections();
      http.close();
    },
  };
}
const signal = () => AbortSignal.timeout(5000);

test("REST: pods and secrets use the namespace, bearer token and the right verbs", async () => {
  const fake = await server((request) => {
    if (request.method === "GET" && request.url!.includes("/pods/missing")) return { status: 404 };
    if (request.method === "POST") return { status: 201, body: { metadata: { name: "created" } } };
    if (request.method === "GET" && request.url!.includes("labelSelector"))
      return { status: 200, body: { items: [{ metadata: { name: "a" } }] } };
    return { status: 200, body: {} };
  });
  try {
    const { api, requests } = fake;
    assert.equal(await api.getPod("missing", signal()), undefined);
    assert.equal((await api.createPod(buildPodStub(), signal())).metadata.name, "created");
    assert.equal((await api.listPods("overlord.io/owner=x", signal())).length, 1);
    await api.patchSecret("s", { ownerReferences: [{ kind: "Pod" }] }, signal());
    await api.deleteSecret("s", signal());
    await api.deletePod("p", signal());
    assert.ok(requests.every((r) => r.headers.authorization === "Bearer tkn"));
    assert.equal(requests[1].url, "/api/v1/namespaces/agents/pods");
    assert.match(requests[2].url, /labelSelector=overlord\.io%2Fowner%3Dx/);
    assert.equal(requests[3].method, "PATCH");
    assert.equal(requests[3].headers["content-type"], "application/merge-patch+json");
    assert.deepEqual(JSON.parse(requests[3].body), {
      metadata: { ownerReferences: [{ kind: "Pod" }] },
    });
    assert.match(requests[5].url, /gracePeriodSeconds=0/);
  } finally {
    fake.close();
  }
});

test("REST: errors carry the API message and status; delete of a missing object is fine", async () => {
  const fake = await server((request) =>
    request.method === "DELETE"
      ? { status: 404 }
      : { status: 403, body: { message: 'pods "x" is forbidden: violates PodSecurity' } },
  );
  try {
    await assert.rejects(
      fake.api.createPod(buildPodStub(), signal()),
      (error) =>
        error instanceof KubeError && error.status === 403 && /PodSecurity/.test(error.message),
    );
    await fake.api.deletePod("gone", signal());
  } finally {
    fake.close();
  }
});

test("REST: access review posts a SelfSubjectAccessReview for the namespace and reads allowed", async () => {
  const fake = await server((request, body) => {
    const attributes = JSON.parse(body).spec.resourceAttributes;
    assert.equal(request.url, "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews");
    return { status: 201, body: { status: { allowed: attributes.verb === "get" } } };
  });
  try {
    assert.equal(await fake.api.reviewAccess({ verb: "get", resource: "pods" }, signal()), true);
    assert.equal(
      await fake.api.reviewAccess(
        { verb: "create", resource: "pods", subresource: "exec" },
        signal(),
      ),
      false,
    );
    assert.deepEqual(JSON.parse(fake.requests[1].body).spec.resourceAttributes, {
      namespace: "agents",
      verb: "create",
      resource: "pods",
      subresource: "exec",
    });
  } finally {
    fake.close();
  }
});

test("REST: dry-run create posts to the kind's collection with dryRun=All and surfaces the rejection", async () => {
  const fake = await server((request) =>
    request.url!.includes("/secrets")
      ? { status: 403, body: { message: "exceeded quota: agents" } }
      : { status: 201 },
  );
  try {
    await fake.api.dryRunCreate(buildPodStub(), signal());
    assert.equal(fake.requests[0].url, "/api/v1/namespaces/agents/pods?dryRun=All");
    await assert.rejects(
      fake.api.dryRunCreate(
        { apiVersion: "v1", kind: "Secret", metadata: { name: "s", labels: {} }, type: "Opaque" },
        signal(),
      ),
      (error) => error instanceof KubeError && /exceeded quota/.test(error.message),
    );
    assert.equal(fake.requests[1].url, "/api/v1/namespaces/agents/secrets?dryRun=All");
  } finally {
    fake.close();
  }
});

const frame = (channel: number, text: string) =>
  Buffer.concat([Buffer.from([channel]), Buffer.from(text)]);

test("exec over WebSocket v5: command in the query, stdin then EOF, output and exit code", async () => {
  const received: Buffer[] = [];
  let query = "";
  const fake = await server(
    () => ({ status: 200 }),
    (socket, request) => {
      query = request.url!;
      socket.on("message", (data) => {
        received.push(Buffer.from(data as Buffer));
        if (Buffer.from(data as Buffer)[0] === 255) {
          socket.send(frame(1, "out "));
          socket.send(frame(2, "err"));
          socket.send(
            frame(
              3,
              JSON.stringify({
                status: "Failure",
                details: { causes: [{ reason: "ExitCode", message: "7" }] },
              }),
            ),
          );
          socket.close();
        }
      });
    },
  );
  try {
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    const outcome = await fake.api.exec({
      pod: "p1",
      argv: ["/bin/sh", "-c", "echo $1", "overlord", "a b"],
      stdin: "hello",
      signal: signal(),
      onStdout: (chunk) => chunks.push(chunk),
      onStderr: (chunk) => errors.push(chunk),
    });
    assert.deepEqual(outcome, { kind: "exit", code: 7 });
    // stderr never reaches onStdout: the stream loop counts stdout bytes as the log offset.
    assert.equal(Buffer.concat(chunks).toString(), "out ");
    assert.equal(Buffer.concat(errors).toString(), "err");
    assert.match(query, /^\/api\/v1\/namespaces\/agents\/pods\/p1\/exec\?/);
    const params = new URL(`http://x${query}`).searchParams;
    assert.deepEqual(params.getAll("command"), ["/bin/sh", "-c", "echo $1", "overlord", "a b"]);
    assert.equal(params.get("container"), "environment");
    assert.equal(params.get("stdin"), "true");
    assert.deepEqual([...received[0]], [0, ...Buffer.from("hello")]);
    assert.deepEqual([...received[1]], [255, 0]);
  } finally {
    fake.close();
  }
});

test("exec: a connection that ends without a status is reported as lost; abort rejects", async () => {
  const fake = await server(
    () => ({ status: 200 }),
    (socket) => {
      socket.on("message", () => {});
      socket.send(frame(1, "partial"));
      setTimeout(() => socket.terminate(), 30);
    },
  );
  try {
    const outcome = await fake.api.exec({
      pod: "p",
      argv: ["x"],
      signal: signal(),
      onStdout: () => {},
    });
    assert.deepEqual(outcome, { kind: "lost" });
  } finally {
    fake.close();
  }
  const hanging = await server(
    () => ({ status: 200 }),
    () => {},
  );
  try {
    const controller = new AbortController();
    const pending = hanging.api.exec({
      pod: "p",
      argv: ["x"],
      signal: controller.signal,
      onStdout: () => {},
    });
    setTimeout(() => controller.abort(new Error("stop")), 30);
    await assert.rejects(pending, /stop/);
  } finally {
    hanging.close();
  }
});

function buildPodStub() {
  return buildPod({
    owner: "o",
    instance: {
      id: "i",
      backend: "kubernetes",
      providerResourceId: "",
      definitionId: "d",
      definitionVersion: 1,
      fingerprint: "f",
      scope: { kind: "work", key: "k", tenantId: "t" },
      state: "ready",
      createdAt: "2026-01-01T00:00:00Z",
      expiresAt: "2026-01-01T01:00:00Z",
    },
    image: "img",
    serviceAccount: "sa",
    workspaceClaim: "pvc",
    env: {},
    cache: false,
    network: "isolated",
  });
}

test("REST: PVCs are created, read and only relabelled, never deleted", async () => {
  const fake = await server((request) => {
    if (request.method === "GET" && request.url!.includes("/persistentvolumeclaims/missing"))
      return { status: 404 };
    if (request.method === "POST") return { status: 201, body: { metadata: { name: "claim" } } };
    return { status: 200, body: { metadata: { name: "claim" } } };
  });
  try {
    const { api, requests } = fake;
    assert.equal(await api.getPvc("missing", signal()), undefined);
    const pvc = { apiVersion: "v1", kind: "PersistentVolumeClaim" } as never;
    assert.equal((await api.createPvc(pvc, signal())).metadata.name, "claim");
    await api.patchPvcLabels("claim", { "overlord.io/archived": "true", gone: null }, signal());
    assert.deepEqual(
      requests.map((r) => `${r.method} ${r.url}`),
      [
        "GET /api/v1/namespaces/agents/persistentvolumeclaims/missing",
        "POST /api/v1/namespaces/agents/persistentvolumeclaims",
        "PATCH /api/v1/namespaces/agents/persistentvolumeclaims/claim",
      ],
    );
    assert.equal(requests[2].headers["content-type"], "application/merge-patch+json");
    assert.deepEqual(JSON.parse(requests[2].body), {
      metadata: { labels: { "overlord.io/archived": "true", gone: null } },
    });
  } finally {
    fake.close();
  }
});
