import type { RuntimeDescriptor } from "@overlord/core/domain";

export const claudeDescriptor: RuntimeDescriptor = {
  id: "claude",
  name: "Claude Code",
  executable: "claude",
  subscription: "Claude subscription",
  settings: [
    {
      key: "model",
      label: "Model",
      pattern: "^[A-Za-z0-9._:/[\\]-]{1,128}$",
      suggestions: ["sonnet", "opus", "haiku"],
    },
    { key: "effort", label: "Effort", options: ["low", "medium", "high", "xhigh", "max"] },
  ],
  login: {
    kind: "token",
    steps: [
      "On your computer, install Claude Code and sign in with your account.",
      "Run `claude setup-token` in a terminal: it prints the token.",
      "Copy it and paste it here.",
    ],
  },
};
