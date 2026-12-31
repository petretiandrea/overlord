import { readFileSync } from "node:fs";
import { HttpKubeApi, inClusterConfig } from "./http-api.js";
import type { KubeApi } from "./api.js";
import { KubernetesExecutionBackend } from "./execution-backend.js";
import { KubernetesWorkspaces } from "./workspaces.js";
import { KubernetesEnvironmentImages } from "./images.js";
import { parseQuantity } from "./resources.js";

/** Content of `kubernetes.json`, read at every controller start (ADR 0014). */
export interface KubernetesConfig {
  /** The only namespace the controller touches. */
  namespace: string;
  serviceAccount: string;
  /** Outside the cluster: where to reach the API server. Absent means in-cluster. */
  apiServer?: { url: string; tokenFile: string; caFile?: string };
  pvc: {
    /** The cluster default when absent. */
    storageClass?: string;
    size: string;
    accessMode: "ReadWriteOnce" | "ReadWriteOncePod";
    /** Group owning the workspace volume; absent lets the platform assign one. */
    fsGroup?: number;
  };
  /** Default CPU and memory of an environment, overridden by the blueprint (ADR 0012). */
  resources: {
    cpus?: string;
    /** Burst ceiling above `cpus`; absent keeps requests equal to limits. */
    cpuLimit?: string;
    memory?: string;
    /** Sizes of the /tmp and /cache emptyDirs and of the log margin (ADR 0012, punto 2). */
    tmpSizeLimit?: string;
    cacheSizeLimit?: string;
    logMargin?: string;
  };
  /** The published agent image: detected toolchains swap it for its -go/-python variants. */
  agentImage?: string;
  /** How long a Pod may stay unschedulable inside `provision`. */
  readyTimeoutSeconds: number;
  networkPolicy: { enabled: boolean };
  imagePullSecrets: string[];
}

const fail = (message: string): never => {
  throw new Error(`kubernetes.json: ${message}`);
};
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function section(
  value: unknown,
  path: string,
  allowed: readonly string[],
): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isObject(value)) return fail(`${path} must be an object`);
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) fail(`unknown key ${path === "" ? "" : `${path}.`}${key}`);
  return value;
}
function text(value: unknown, path: string, pattern: RegExp, hint: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !pattern.test(value)) return fail(`${path} must be ${hint}`);
  return value;
}

const dnsLabel = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const quantity = /^[1-9]\d*(\.\d+)?([KMGTPE]i|[kMGTPE]|m)?$/;
const cpuQuantity = /^(0?\.\d+|[1-9]\d*(\.\d+)?)m?$/;
const memory = /^[1-9]\d*([mg]|[KMGTPE]i|[kMGTPE])?$/i;

/** Validates `kubernetes.json` and applies the defaults; unknown keys are errors (typos). */
export function parseKubernetesConfig(raw: unknown): KubernetesConfig {
  if (!isObject(raw)) return fail("must be a JSON object");
  const root = section(raw, "", [
    "namespace",
    "serviceAccount",
    "apiServer",
    "pvc",
    "resources",
    "agentImage",
    "readyTimeoutSeconds",
    "networkPolicy",
    "imagePullSecrets",
  ]);
  const namespace = text(root.namespace, "namespace", dnsLabel, "a DNS label");
  if (!namespace) return fail("namespace is required");
  const pvc = section(root.pvc, "pvc", ["storageClass", "size", "accessMode", "fsGroup"]);
  const accessMode = pvc.accessMode ?? "ReadWriteOnce";
  if (accessMode !== "ReadWriteOnce" && accessMode !== "ReadWriteOncePod")
    fail("pvc.accessMode must be ReadWriteOnce or ReadWriteOncePod");
  if (
    pvc.fsGroup !== undefined &&
    (typeof pvc.fsGroup !== "number" || !Number.isInteger(pvc.fsGroup) || pvc.fsGroup < 1)
  )
    fail("pvc.fsGroup must be a positive integer");
  const resources = section(root.resources, "resources", [
    "cpus",
    "cpuLimit",
    "memory",
    "tmpSizeLimit",
    "cacheSizeLimit",
    "logMargin",
  ]);
  const size = (key: string) =>
    text(resources[key], `resources.${key}`, quantity, "a quantity such as 1Gi");
  const timeout = root.readyTimeoutSeconds ?? 300;
  if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1)
    fail("readyTimeoutSeconds must be a positive integer");
  const network = section(root.networkPolicy, "networkPolicy", ["enabled"]);
  if (network.enabled !== undefined && typeof network.enabled !== "boolean")
    fail("networkPolicy.enabled must be a boolean");
  const secrets = root.imagePullSecrets ?? [];
  if (!Array.isArray(secrets) || secrets.some((name) => !dnsLabel.test(String(name))))
    fail("imagePullSecrets must be a list of Secret names");
  let apiServer: KubernetesConfig["apiServer"];
  if (root.apiServer !== undefined) {
    const server = section(root.apiServer, "apiServer", ["url", "tokenFile", "caFile"]);
    const url = text(server.url, "apiServer.url", /^https?:\/\/\S+$/, "an http(s) URL");
    const tokenFile = text(server.tokenFile, "apiServer.tokenFile", /^.+$/, "a file path");
    if (!url || !tokenFile) return fail("apiServer needs url and tokenFile");
    apiServer = {
      url,
      tokenFile,
      caFile: text(server.caFile, "apiServer.caFile", /^.+$/, "a file path"),
    };
  }
  return {
    namespace,
    serviceAccount:
      text(root.serviceAccount, "serviceAccount", dnsLabel, "a ServiceAccount name") ??
      "overlord-agents",
    ...(apiServer ? { apiServer } : {}),
    pvc: {
      storageClass: text(
        pvc.storageClass,
        "pvc.storageClass",
        /^[a-z0-9.-]+$/,
        "a StorageClass name",
      ),
      size: text(pvc.size, "pvc.size", quantity, "a Kubernetes quantity such as 10Gi") ?? "10Gi",
      accessMode: accessMode as "ReadWriteOnce" | "ReadWriteOncePod",
      fsGroup: pvc.fsGroup as number | undefined,
    },
    resources: {
      cpus: text(
        resources.cpus,
        "resources.cpus",
        cpuQuantity,
        "a CPU quantity such as 2, 0.5 or 500m",
      ),
      cpuLimit:
        resources.cpuLimit === "" || resources.cpuLimit === undefined
          ? undefined
          : text(
              resources.cpuLimit,
              "resources.cpuLimit",
              cpuQuantity,
              "a CPU quantity such as 2, 1 or 1500m",
            ),
      memory: text(resources.memory, "resources.memory", memory, "a memory size such as 4g"),
      tmpSizeLimit: size("tmpSizeLimit"),
      cacheSizeLimit: size("cacheSizeLimit"),
      logMargin: size("logMargin"),
    },
    agentImage: text(root.agentImage, "agentImage", /^\S+$/, "an image reference"),
    readyTimeoutSeconds: timeout as number,
    networkPolicy: { enabled: network.enabled === true },
    imagePullSecrets: secrets as string[],
  };
}

export interface KubernetesWiring {
  /** Backend key and, by declaration, the key of its workspace provider (ADR 0007, punto 4). */
  key: string;
  workspaceProvider: string;
  backend: KubernetesExecutionBackend;
  workspaces: KubernetesWorkspaces;
  /** Image port: registered in the catalog beside the backend. */
  images: KubernetesEnvironmentImages;
  /** Present when the agent image is known: Kubernetes never installs toolchains. */
  toolchainVariants?: { agentImage: string };
}

/** Quantity of bytes to whole Mi, rounded up; a size the parser accepted always converts. */
const mebibytes = (quantity: string | undefined): number | undefined =>
  quantity === undefined ? undefined : Math.ceil(parseQuantity(quantity) / 1024 ** 2);

export interface KubernetesWiringOptions {
  owner: string;
  /** Tests inject a fake; otherwise the API client comes from `config` (or the cluster). */
  api?: KubeApi;
  workSecret?: ConstructorParameters<typeof KubernetesExecutionBackend>[1]["workSecret"];
}

/** Builds the backend and its PVC workspace provider from a validated `kubernetes.json`. */
export function createKubernetes(
  config: KubernetesConfig,
  options: KubernetesWiringOptions,
): KubernetesWiring {
  const api =
    options.api ??
    new HttpKubeApi(
      config.apiServer
        ? {
            server: config.apiServer.url,
            token: readFileSync(config.apiServer.tokenFile, "utf8").trim(),
            ca: config.apiServer.caFile ? readFileSync(config.apiServer.caFile, "utf8") : undefined,
            namespace: config.namespace,
          }
        : inClusterConfig(config.namespace),
    );
  const key = "kubernetes";
  return {
    key,
    workspaceProvider: key,
    backend: new KubernetesExecutionBackend(options.owner, {
      api,
      serviceAccount: config.serviceAccount,
      backendKey: key,
      fsGroup: config.pvc.fsGroup,
      networkPolicies: config.networkPolicy.enabled,
      imagePullSecrets: config.imagePullSecrets,
      defaults: {
        cpus: config.resources.cpus,
        cpuLimit: config.resources.cpuLimit,
        memory: config.resources.memory,
        storage: Object.fromEntries(
          Object.entries({
            tmpMi: mebibytes(config.resources.tmpSizeLimit),
            cacheMi: mebibytes(config.resources.cacheSizeLimit),
            marginMi: mebibytes(config.resources.logMargin),
          }).filter(([, value]) => value !== undefined),
        ),
      },
      readyTimeoutMs: config.readyTimeoutSeconds * 1000,
      agentImage: config.agentImage,
      workSecret: options.workSecret,
    }),
    workspaces: new KubernetesWorkspaces(api, options.owner, {
      size: config.pvc.size,
      accessMode: config.pvc.accessMode,
      storageClass: config.pvc.storageClass,
    }),
    images: new KubernetesEnvironmentImages({
      api,
      imagePullSecrets: config.imagePullSecrets,
      agentImage: config.agentImage,
    }),
    ...(config.agentImage ? { toolchainVariants: { agentImage: config.agentImage } } : {}),
  };
}
