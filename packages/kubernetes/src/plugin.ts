import type { BackendPlugin } from "@overlord/core/application";
import { createKubernetes, parseKubernetesConfig, type KubernetesConfig } from "./config.js";

/** Native Pods. Opt-in: it exists only with a valid kubernetes.json, read at every start (ADR 0014). */
export const kubernetesBackend: BackendPlugin<KubernetesConfig> = {
  id: "kubernetes",
  label: "Use Kubernetes (needs kubernetes.json in the data folder)",
  configSchema: { parse: parseKubernetesConfig },
  configFile: "kubernetes.json",
  create(config, context) {
    const { backend, workspaceProvider, workspaces, images, toolchainVariants } = createKubernetes(
      config,
      { owner: context.owner },
    );
    return {
      backend,
      workspaceProvider,
      workspaces,
      images,
      ...(toolchainVariants ? { toolchainVariants } : {}),
    };
  },
};
