/** The manual's table of contents: every file of docs/manual, in reading order (test/manual-links.test.ts). */
export interface ManualPage {
  /** Path under docs/manual. */
  file: string;
  title: string;
}

export const manualSections: { title: string; pages: ManualPage[] }[] = [
  {
    title: "Start here",
    pages: [
      { file: "index.md", title: "Overview" },
      { file: "concepts.md", title: "Concepts" },
      { file: "architecture.md", title: "Architecture" },
      { file: "work-lifecycle.md", title: "How a Work runs" },
    ],
  },
  {
    title: "Install",
    pages: [
      { file: "install-compose.md", title: "Docker Compose" },
      { file: "install-kubernetes.md", title: "Kubernetes" },
      { file: "getting-started.md", title: "Getting started" },
    ],
  },
  {
    title: "Use",
    pages: [
      { file: "using-overlord.md", title: "Using Overlord" },
      { file: "agents.md", title: "Agents" },
      { file: "teams-and-intake.md", title: "Teams and intake" },
      { file: "environments.md", title: "Environments" },
      { file: "credentials.md", title: "Credentials" },
      { file: "webhooks-and-schedules.md", title: "Webhooks and schedules" },
    ],
  },
  {
    title: "Configure and run",
    pages: [
      { file: "configuration.md", title: "Configuration" },
      { file: "reference/settings.md", title: "Settings reference" },
      { file: "reference/helm-values.md", title: "Helm values reference" },
      { file: "security.md", title: "Security" },
      { file: "operations.md", title: "Operations" },
      { file: "api.md", title: "API" },
    ],
  },
];

export const manualPages = manualSections.flatMap((section) => section.pages);

/** `reference/settings.md` ↔ `reference/settings`, the part of the URL after /app/docs/. */
export const slugOf = (file: string) => file.replace(/\.md$/, "").replace(/^index$/, "");
