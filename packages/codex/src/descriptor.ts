import type { RuntimeDescriptor } from "@overlord/core/domain";

export const codexDescriptor: RuntimeDescriptor = {
  id: "codex",
  name: "Codex",
  executable: "codex",
  subscription: "ChatGPT subscription",
  settings: [
    { key: "model", label: "Model", pattern: "^[A-Za-z0-9._:/-]{1,128}$" },
    { key: "effort", label: "Effort", options: ["low", "medium", "high", "xhigh"] },
  ],
  // The ChatGPT refresh token rotates: two executions must never share the login (ADR 0009).
  loginConcurrency: 1,
  login: { kind: "device-code", url: "https://auth.openai.com/codex/device" },
};
