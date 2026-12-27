import { z } from "zod";
import { parseCron } from "./schedules.js";
import type { IntakeRule, Profile } from "@overlord/core/domain";
import { defaultExecutionConfig } from "@overlord/core/domain";

const id = z.string().trim().min(1);
const replyTarget = z.discriminatedUnion("provider", [
  z.strictObject({
    provider: z.literal("slack"),
    channel: z.string().regex(/^[A-Z0-9]+$/),
    thread: z
      .string()
      .regex(/^\d+\.\d+$/)
      .optional(),
  }),
  z.strictObject({
    provider: z.literal("github"),
    repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
    issue: z.number().int().min(1),
  }),
]);
/**
 * Entry channels named where their Work ran before Intake rules chose it. A settings file written then must
 * still start the controller, so those keys are accepted and dropped.
 */
const withoutLegacyRoute = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const rest = { ...(value as Record<string, unknown>) };
    for (const key of ["agentId", "environmentId", "workspaceId", "profileId"]) delete rest[key];
    return rest;
  }, schema);
const channel = withoutLegacyRoute(
  z.strictObject({
    reply: z.boolean().default(true),
    allowedUsers: z.array(z.string().trim().min(1)).max(100).default([]),
    allowedRepositories: z.array(z.string().trim().min(1)).max(100).optional(),
  }),
);
const regex = z
  .string()
  .min(1)
  .max(300)
  .refine((value) => {
    try {
      new RegExp(value, "i");
      return true;
    } catch {
      return false;
    }
  }, "Invalid regular expression");
const payloadPath = z
  .string()
  .regex(/^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+|\[\d{1,3}\])*$/, "Invalid path");
const webhookSourceFields = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  secretEnv: z.string().regex(/^[A-Z][A-Z0-9_]+$/),
  signatureHeader: z
    .string()
    .regex(/^[A-Za-z0-9-]+$/)
    .default("x-signature-256"),
  eventPath: payloadPath.optional(),
  events: z.array(z.string().min(1).max(200)).max(50).optional(),
  filters: z
    .array(
      z.strictObject({
        path: payloadPath,
        equals: z.string().max(500).optional(),
        notEquals: z.string().max(500).optional(),
        contains: z.string().max(500).optional(),
        matches: regex.optional(),
        exists: z.boolean().optional(),
      }),
    )
    .max(20)
    .default([]),
  template: z.string().trim().min(1).max(8000),
  idempotencyPath: payloadPath.optional(),
  resourcePath: payloadPath.optional(),
  reply: replyTarget.optional(),
  timestampPath: payloadPath.optional(),
  toleranceSeconds: z.number().int().min(1).max(86400).optional(),
  repositoryHints: z.array(z.string().min(1).max(300)).max(20).optional(),
});
const scheduleFields = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  cron: z.string().refine((value) => {
    try {
      parseCron(value);
      return true;
    } catch {
      return false;
    }
  }, "Invalid cron (5 fields, UTC)"),
  prompt: z.string().trim().min(1).max(20000),
  enabled: z.boolean().default(true),
  repositoryHints: z.array(z.string().min(1).max(300)).max(20).optional(),
  reply: replyTarget.optional(),
});
const webhookSource = withoutLegacyRoute(webhookSourceFields);
const schedule = withoutLegacyRoute(scheduleFields);
const channels = z.strictObject({ github: channel.optional(), slack: channel.optional() });
/** The parts of `execution` that can change while running: who may trigger Work, and from where. */
export const automationSchema = z.strictObject({
  channels,
  webhooks: z.array(webhookSource).max(20),
  schedules: z.array(schedule).max(50),
});
export const automationKeys = ["channels", "webhooks", "schedules"] as const;
const permissionSet = z.strictObject({
  contents: z.enum(["read", "write"]).optional(),
  pull_requests: z.enum(["read", "write"]).optional(),
  issues: z.enum(["read", "write"]).optional(),
  checks: z.enum(["read", "write"]).optional(),
  statuses: z.enum(["read", "write"]).optional(),
  actions: z.enum(["read", "write"]).optional(),
  workflows: z.enum(["read", "write"]).optional(),
});
const blueprintSchema = z.strictObject({
  base: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/),
  initialize: z.array(z.string().trim().min(1).max(4000)).max(40).default([]),
  setup: z.array(z.string().trim().min(1).max(2000)).max(20).default([]),
  verify: z.array(z.string().trim().min(1).max(2000)).max(20).default([]),
  timeoutMs: z.number().int().min(1000).max(3600000).default(600000),
  env: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/), z.string().max(2000)).default({}),
  cache: z.boolean().default(false),
  cpus: z
    .string()
    .regex(/^\d+(\.\d+)?$/)
    .optional(),
  memory: z
    .string()
    .regex(/^[1-9]\d*[mgMG]$/)
    .optional(),
  maxAgeHours: z
    .number()
    .positive()
    .max(24 * 90)
    .optional(),
});
const version = z.number().int().positive();
const strings = z.record(z.string().min(1), z.string());

export const orchestrationConfigSchema = z
  .strictObject({
    version: z.literal(1),
    revision: z.number().int().positive().default(1),
    integrations: z.array(
      z.strictObject({
        id,
        provider: id,
        eventTypes: z.array(id).min(1),
        createWorkOn: z.array(id),
        answerInPlace: z.boolean().optional(),
      }),
    ),
    agents: z
      .array(
        z.strictObject({
          id,
          name: id.max(100).optional(),
          enabled: z.boolean().optional(),
          version,
          runtime: id,
          instructionsRef: id,
          capabilities: z.array(id),
          settings: strings.optional(),
          skills: z.array(id).max(50).optional(),
        }),
      )
      .default([]),
    workspaces: z.array(
      z.strictObject({
        id,
        version,
        isolation: z.literal("per_work"),
        provider: id.optional(),
      }),
    ),
    environments: z.array(
      z.strictObject({
        id,
        version,
        backend: id,
        capabilities: z.array(id),
        configuration: strings,
        blueprint: blueprintSchema.optional(),
        network: z.enum(["isolated", "egress"]).optional(),
      }),
    ),
    /** Loaded from the Profile store on every read and never written to this file. */
    profiles: z.array(z.custom<Profile>()).default([]),
    intakeRules: z.array(z.custom<IntakeRule>()).default([]),
    environmentManagement: z
      .strictObject({ enabled: z.boolean().default(false) })
      .default({ enabled: false }),
    workspaceRetention: z
      .strictObject({
        enabled: z.boolean().default(false),
        archiveAfterMs: z.number().int().nonnegative().max(31536000000).default(172800000),
        releaseAfterMs: z.number().int().nonnegative().max(31536000000).default(604800000),
      })
      .default({ enabled: false, archiveAfterMs: 172800000, releaseAfterMs: 604800000 }),
    /** The local backends; one switched off is not registered, so it is never inventoried or used. */
    backends: z
      .strictObject({
        docker: z.strictObject({ enabled: z.boolean().default(true) }).default({ enabled: true }),
        kubernetes: z
          .strictObject({ enabled: z.boolean().default(true) })
          .default({ enabled: true }),
      })
      .default({ docker: { enabled: true }, kubernetes: { enabled: true } }),
    sshBackends: z
      .array(
        z.strictObject({
          id: z
            .string()
            .regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/)
            .refine((value) => value !== "docker" && value !== "git", "Reserved adapter key"),
          destination: z.string().regex(/^[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+$/),
          port: z.number().int().min(1).max(65535).default(22),
          identityFileEnv: z.string().regex(/^[A-Z][A-Z0-9_]+$/),
          knownHostsFileEnv: z.string().regex(/^[A-Z][A-Z0-9_]+$/),
          workspaceRoot: z.string().regex(/^\/[A-Za-z0-9_./-]+$/),
          dockerSocket: z
            .string()
            .regex(/^unix:\/\/\/[A-Za-z0-9_./-]+\.sock$/)
            .default("unix:///var/run/docker.sock"),
        }),
      )
      .default([]),
    execution: z
      .strictObject({
        enabled: z.boolean().default(false),
        maxConcurrent: z
          .number()
          .int()
          .min(1)
          .max(32)
          .default(defaultExecutionConfig.maxConcurrent),
        leaseMs: z.number().int().min(1000).max(300000).default(defaultExecutionConfig.leaseMs),
        runTimeoutMs: z
          .number()
          .int()
          .min(1000)
          .max(86400000)
          .default(defaultExecutionConfig.runTimeoutMs),
        maxAttempts: z.number().int().min(1).max(10).default(defaultExecutionConfig.maxAttempts),
        retryBaseMs: z
          .number()
          .int()
          .min(100)
          .max(60000)
          .default(defaultExecutionConfig.retryBaseMs),
        contextMaxChars: z
          .number()
          .int()
          .min(1000)
          .max(1000000)
          .default(defaultExecutionConfig.contextMaxChars),
        allowNetworkEgress: z.boolean().default(false),
        detectToolchains: z.boolean().optional(),
        allowedActions: z.array(id).default([]),
        allowedCredentials: z.array(id).default([]),
        maxFollowUps: z.number().int().min(0).max(20).default(3),
        feedbackOwners: z.array(z.string().min(1).max(100)).max(50).default([]),
        github: z
          .strictObject({
            permissions: permissionSet.default({ contents: "write", pull_requests: "write" }),
            repositories: z
              .record(z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/), permissionSet)
              .optional(),
          })
          .default({ permissions: { contents: "write", pull_requests: "write" } }),
        channels: channels.default({}),
        webhooks: z.array(webhookSource).max(20).default([]),
        schedules: z.array(schedule).max(50).default([]),
        budget: z
          .strictObject({
            maxTokens: z.number().int().min(1).optional(),
            maxCostUsd: z.number().positive().optional(),
            maxExecutions: z.number().int().min(1).optional(),
            maxMinutes: z.number().positive().optional(),
          })
          .optional(),
      })
      .default(() => ({
        ...structuredClone(defaultExecutionConfig),
        allowedActions: [],
        allowedCredentials: [],
        maxFollowUps: 3,
        feedbackOwners: [],
        github: { permissions: { contents: "write", pull_requests: "write" } as const },
        channels: {},
        webhooks: [],
        schedules: [],
        enabled: false,
      })),
    outboundIntegrations: z
      .array(
        z.discriminatedUnion("provider", [
          z.strictObject({
            id,
            provider: z.literal("linear"),
            tokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]+$/),
          }),
          z.strictObject({ id, provider: z.literal("github") }),
        ]),
      )
      .default([]),
  })
  .superRefine((config, context) => {
    if (new Set(config.sshBackends.map((entry) => entry.id)).size !== config.sshBackends.length)
      context.addIssue({
        code: "custom",
        path: ["sshBackends"],
        message: "Duplicate SSH backend key",
      });
    if (config.execution.enabled && !config.environmentManagement.enabled)
      context.addIssue({
        code: "custom",
        path: ["execution", "enabled"],
        message: "Execution requires environment management",
      });
    if (
      new Set(config.outboundIntegrations.map((entry) => entry.id)).size !==
      config.outboundIntegrations.length
    )
      context.addIssue({
        code: "custom",
        path: ["outboundIntegrations"],
        message: "Duplicate outbound integration ID",
      });
    for (const key of ["integrations", "agents", "workspaces", "environments"] as const) {
      const seen = new Set<string>();
      config[key].forEach((item, index) => {
        if (seen.has(item.id))
          context.addIssue({ code: "custom", path: [key, index, "id"], message: "Duplicate ID" });
        seen.add(item.id);
      });
    }
    config.environments.forEach((environment, index) => {
      if (
        (environment.backend === "docker" && !config.backends.docker.enabled) ||
        (environment.backend === "kubernetes" && !config.backends.kubernetes.enabled)
      )
        context.addIssue({
          code: "custom",
          path: ["environments", index, "backend"],
          message: "This backend is switched off in the settings",
        });
      if (
        config.sshBackends.some((entry) => entry.id === environment.backend) &&
        !config.workspaces.some((workspace) => workspace.provider === environment.backend)
      )
        context.addIssue({
          code: "custom",
          path: ["environments", index],
          message: "SSH backend requires a matching remote workspace provider",
        });
    });
    config.integrations.forEach((integration, index) => {
      if (integration.createWorkOn.some((type) => !integration.eventTypes.includes(type)))
        context.addIssue({
          code: "custom",
          path: ["integrations", index, "createWorkOn"],
          message: "Creation events must be subscribed",
        });
    });
  });

export type OrchestrationSettings = z.infer<typeof orchestrationConfigSchema>;
