import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { readFileSync } from "node:fs";
import { WebSocket } from "ws";
import {
  KubeError,
  type ExecOutcome,
  type ExecRequest,
  type AccessAttributes,
  type KubeApi,
  type ResourceQuotaManifest,
  type PvcManifest,
  type SecretManifest,
} from "./api.js";
import { closeStdinFrame, parseExecFrame, statusExitCode, stdinFrame } from "./exec.js";
import { containerName, type PodManifest } from "./manifest.js";

export interface HttpKubeConfig {
  /** API server base URL, e.g. https://10.0.0.1:6443. */
  server: string;
  token: string;
  /** PEM CA of the API server; the system store when omitted. */
  ca?: string;
  /** The agents namespace: the only one the backend ever touches. */
  namespace: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const inClusterDir = "/var/run/secrets/kubernetes.io/serviceaccount";

/** Config of a process running inside the cluster; the namespace still comes from the caller. */
export function inClusterConfig(namespace: string): HttpKubeConfig {
  const host = process.env.KUBERNETES_SERVICE_HOST;
  const port = process.env.KUBERNETES_SERVICE_PORT ?? "443";
  if (!host) throw new Error("Not running inside a Kubernetes cluster");
  return {
    server: `https://${host.includes(":") ? `[${host}]` : host}:${port}`,
    token: readFileSync(`${inClusterDir}/token`, "utf8").trim(),
    ca: readFileSync(`${inClusterDir}/ca.crt`, "utf8"),
    namespace,
  };
}

/** Kubernetes API over HTTPS with a bearer token: no kubeconfig, no client library. */
interface CallOptions {
  body?: unknown;
  contentType?: string;
  /** Error statuses returned to the caller instead of thrown. */
  tolerate?: number[];
}

export class HttpKubeApi implements KubeApi {
  constructor(private readonly config: HttpKubeConfig) {}

  private path(kind: string, name?: string) {
    return `/api/v1/namespaces/${encodeURIComponent(this.config.namespace)}/${kind}${name ? `/${encodeURIComponent(name)}` : ""}`;
  }

  private send(
    method: string,
    path: string,
    signal: AbortSignal,
    body?: unknown,
    contentType = "application/json",
  ): Promise<{ status: number; body: Json }> {
    const url = new URL(path, this.config.server);
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const request = send(
        url,
        {
          method,
          ca: this.config.ca,
          signal,
          headers: {
            authorization: `Bearer ${this.config.token}`,
            accept: "application/json",
            ...(payload === undefined
              ? {}
              : { "content-type": contentType, "content-length": Buffer.byteLength(payload) }),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let parsed: Json = {};
            try {
              parsed = text ? JSON.parse(text) : {};
            } catch {
              parsed = { message: text.slice(0, 200) };
            }
            resolve({ status: response.statusCode ?? 0, body: parsed });
          });
          response.on("error", reject);
        },
      );
      request.on("error", reject);
      request.end(payload);
    });
  }

  private async call(
    method: string,
    path: string,
    signal: AbortSignal,
    { body, contentType, tolerate = [] }: CallOptions = {},
  ) {
    const result = await this.send(method, path, signal, body, contentType);
    if (result.status >= 400 && !tolerate.includes(result.status))
      throw new KubeError(result.status, result.body?.message ?? `HTTP ${result.status}`);
    return result;
  }

  async createPod(pod: PodManifest, signal: AbortSignal) {
    return (await this.call("POST", this.path("pods"), signal, { body: pod })).body as PodManifest;
  }
  async getPod(name: string, signal: AbortSignal) {
    const result = await this.call("GET", this.path("pods", name), signal, { tolerate: [404] });
    return result.status === 404 ? undefined : (result.body as PodManifest);
  }
  async deletePod(name: string, signal: AbortSignal) {
    await this.call("DELETE", `${this.path("pods", name)}?gracePeriodSeconds=0`, signal, {
      tolerate: [404],
    });
  }
  async listPods(labelSelector: string, signal: AbortSignal) {
    const result = await this.call(
      "GET",
      `${this.path("pods")}?labelSelector=${encodeURIComponent(labelSelector)}`,
      signal,
    );
    return (result.body.items ?? []) as PodManifest[];
  }
  async createSecret(secret: SecretManifest, signal: AbortSignal) {
    return (await this.call("POST", this.path("secrets"), signal, { body: secret }))
      .body as SecretManifest;
  }
  async getSecret(name: string, signal: AbortSignal) {
    const result = await this.call("GET", this.path("secrets", name), signal, { tolerate: [404] });
    return result.status === 404 ? undefined : (result.body as SecretManifest);
  }
  async patchSecret(name: string, patch: { ownerReferences: unknown[] }, signal: AbortSignal) {
    await this.call("PATCH", this.path("secrets", name), signal, {
      body: { metadata: { ownerReferences: patch.ownerReferences } },
      contentType: "application/merge-patch+json",
    });
  }
  async listSecrets(labelSelector: string, signal: AbortSignal) {
    const result = await this.call(
      "GET",
      `${this.path("secrets")}?labelSelector=${encodeURIComponent(labelSelector)}`,
      signal,
    );
    return (result.body.items ?? []) as SecretManifest[];
  }
  async deleteSecret(name: string, signal: AbortSignal) {
    await this.call("DELETE", this.path("secrets", name), signal, { tolerate: [404] });
  }

  async createPvc(pvc: PvcManifest, signal: AbortSignal) {
    return (await this.call("POST", this.path("persistentvolumeclaims"), signal, { body: pvc }))
      .body as PvcManifest;
  }
  async getPvc(name: string, signal: AbortSignal) {
    const result = await this.call("GET", this.path("persistentvolumeclaims", name), signal, {
      tolerate: [404],
    });
    return result.status === 404 ? undefined : (result.body as PvcManifest);
  }
  async patchPvcLabels(name: string, labels: Record<string, string | null>, signal: AbortSignal) {
    await this.call("PATCH", this.path("persistentvolumeclaims", name), signal, {
      body: { metadata: { labels } },
      contentType: "application/merge-patch+json",
    });
  }
  async deletePvc(name: string, signal: AbortSignal) {
    await this.call("DELETE", this.path("persistentvolumeclaims", name), signal, {
      tolerate: [404],
    });
  }
  async listResourceQuotas(signal: AbortSignal) {
    const result = await this.call("GET", this.path("resourcequotas"), signal);
    return (result.body.items ?? []) as ResourceQuotaManifest[];
  }

  async reviewAccess(attributes: AccessAttributes, signal: AbortSignal) {
    const result = await this.call(
      "POST",
      "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews",
      signal,
      {
        body: {
          apiVersion: "authorization.k8s.io/v1",
          kind: "SelfSubjectAccessReview",
          spec: {
            resourceAttributes: {
              namespace: this.config.namespace,
              verb: attributes.verb,
              resource: attributes.resource,
              ...(attributes.subresource ? { subresource: attributes.subresource } : {}),
            },
          },
        },
      },
    );
    return result.body?.status?.allowed === true;
  }
  async dryRunCreate(manifest: PodManifest | SecretManifest | PvcManifest, signal: AbortSignal) {
    const kind =
      manifest.kind === "Pod"
        ? "pods"
        : manifest.kind === "Secret"
          ? "secrets"
          : "persistentvolumeclaims";
    await this.call("POST", `${this.path(kind)}?dryRun=All`, signal, { body: manifest });
  }

  /** `pods/exec` over WebSocket `v5.channel.k8s.io` (Kubernetes >= 1.30 supports stdin EOF). */
  exec(request: ExecRequest): Promise<ExecOutcome> {
    const url = new URL(this.path("pods", request.pod) + "/exec", this.config.server);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("container", containerName);
    for (const key of ["stdin", "stdout", "stderr"]) url.searchParams.set(key, "true");
    url.searchParams.set("tty", "false");
    for (const part of request.argv) url.searchParams.append("command", part);
    return new Promise((resolve, reject) => {
      request.signal.throwIfAborted();
      const socket = new WebSocket(url, "v5.channel.k8s.io", {
        ca: this.config.ca,
        headers: { authorization: `Bearer ${this.config.token}` },
      });
      let outcome: ExecOutcome | undefined;
      let failure: KubeError | undefined;
      const onAbort = () => {
        socket.terminate();
        reject(request.signal.reason);
      };
      request.signal.addEventListener("abort", onAbort, { once: true });
      const finish = (result: ExecOutcome | KubeError) => {
        request.signal.removeEventListener("abort", onAbort);
        if (result instanceof KubeError) reject(result);
        else resolve(result);
      };
      socket.on("open", () => {
        if (request.stdin) socket.send(stdinFrame(Buffer.from(request.stdin)));
        socket.send(closeStdinFrame());
      });
      socket.on("message", (data) => {
        const { channel, data: payload } = parseExecFrame(Buffer.from(data as Buffer));
        if (channel === "stdout") request.onStdout(payload);
        else if (channel === "stderr") request.onStderr?.(payload);
        else if (channel === "status") {
          const code = statusExitCode(payload.toString("utf8"));
          if (code !== undefined) outcome = { kind: "exit", code };
          else failure = new KubeError(500, payload.toString("utf8").slice(0, 300));
        }
      });
      socket.on("unexpected-response", (_, response) => {
        const status = response.statusCode ?? 0;
        socket.terminate();
        finish(
          status >= 500 ? { kind: "lost" } : new KubeError(status, `exec refused (HTTP ${status})`),
        );
      });
      socket.on("error", () => {});
      socket.on("close", () => finish(failure ?? outcome ?? { kind: "lost" }));
    });
  }
}
