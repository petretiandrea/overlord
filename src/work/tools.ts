import { createHash } from "node:crypto";
import type { ExecutionRepository, UnitOfWork, WorkRepository } from "@overlord/core/application";
import {
  activeExecution,
  type EnvironmentService,
  type ExecutionScheduler,
} from "@overlord/core/application";
import {
  ownResource,
  ExecutionFailure,
  PlanError,
  RequirementError,
  requirementWarnings,
  parsePlanOperations,
  type PlanOperation,
  type RepositoryCheckout,
  type Work,
} from "@overlord/core/domain";
import type { SqliteTaskRepository } from "@overlord/core/adapters/sqlite-tasks";
import type { SqliteRequirementRepository } from "@overlord/core/adapters/sqlite-requirements";
import type { EnvironmentChecks } from "../checks.js";
import { updateRequirementAndFlag } from "./requirement-update.js";
import type { KnowledgeStore } from "../knowledge.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { AssignableAgent } from "../task-agents.js";

export interface ExecutionTool {
  name: string;
  description: string;
  inputSchema: {
    type: string;
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: boolean;
  };
}
/** A tool as the console lists it: what agents are told, and when not every execution gets it. */
export type CatalogTool = ExecutionTool & { when?: string };
/** A tool this controller offers; `applies` narrows it to some Works, and `when` says which in words. */
interface OfferedTool {
  tool: ExecutionTool;
  when?: string;
  applies?: (work: Work) => boolean;
}
const schema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const string = { type: "string" };
const progressTools: ExecutionTool[] = [
  {
    name: "get_work_progress",
    description:
      "Read this Work's durable plan and verification results across turns. `agents` lists those a Task may be assigned to (id, version, name, role, runtime, and model and effort when set).",
    inputSchema: schema({}),
  },
  {
    name: "record_verification",
    description:
      "Record an observed verification result for this Work. Include actual command and concise evidence. Never mark passed without running check; use not_run with reason when unavailable.",
    inputSchema: schema(
      {
        command: string,
        status: { type: "string", enum: ["passed", "failed", "not_run"] },
        summary: string,
      },
      ["command", "status", "summary"],
    ),
  },
];
const editPlanTool: ExecutionTool = {
  name: "edit_plan",
  description:
    "Edit the Task plan of this Work with operations (add_task, update_task, remove_task, set_depends_on, set_agent). To choose the agent, and so the model, of a Task, give add_task or set_agent an agentRef {id, version} taken from `agents` in get_work_progress; without one the Task runs with this Work's agent. Pass the revision you read; if the plan changed meanwhile the call is rejected with stale_revision and the current plan, so re-read and retry. Overlord runs every Task as a separate agent run, so this is not a checklist: add only work you delegate and will not do yourself. Tasks are session-sized units with dependencies; a Task becomes ready when its dependencies are done. When you finish a Task, record a short outcome with update_task (what you did and what dependents need to know): dependents receive that summary instead of your transcript.",
  inputSchema: schema(
    {
      expectedRevision: { type: "integer", minimum: 0 },
      operations: { type: "array", minItems: 1, maxItems: 50, items: { type: "object" } },
    },
    ["expectedRevision", "operations"],
  ),
};
const requirementTools: ExecutionTool[] = [
  {
    name: "propose_requirements",
    description:
      "Propose the acceptance criteria of this Work as short, verifiable statements (for example: WHEN the user clicks X THE SYSTEM SHALL do Y). Replaces the open proposal; requirements already done or waived are kept. The owner approves them before planning when that step needs approval.",
    inputSchema: schema({ items: { type: "array", minItems: 1, maxItems: 50, items: string } }, [
      "items",
    ]),
  },
  {
    name: "update_requirement",
    description:
      "Update one requirement: change its text, link recorded verification ids, or mark it done with an evidence note (what you checked). Waiving a requirement is the owner's decision, not yours.",
    inputSchema: schema(
      {
        id: string,
        text: string,
        status: { type: "string", enum: ["open", "done"] },
        evidence: string,
        checkRefs: { type: "array", items: string, maxItems: 20 },
      },
      ["id"],
    ),
  },
];
const pullRequestTool: ExecutionTool = {
  name: "create_pull_request",
  description:
    "Create or find PR for an attached, published checkout. Returns actual GitHub URL immediately. When the Work comes from a tracker item, also links the PR to it. Commit and git push the assigned branch first; Overlord verifies the push and that commits are by the App bot.",
  inputSchema: schema({ checkoutId: string, title: string, body: string }, [
    "checkoutId",
    "title",
    "body",
  ]),
};
const noteTool: ExecutionTool = {
  name: "remember_note",
  description:
    "Save a durable, short fact about a repository for FUTURE Works (build/test commands, conventions, pitfalls). repository is the owner/name of one checked out in this Work. Not for task status. Notes are kept on one line and shown to later agents as unverified hints. Never include secrets.",
  inputSchema: schema({ note: string, repository: string }, ["note", "repository"]),
};
const askTool: ExecutionTool = {
  name: "ask_owner",
  description:
    "Ask the person who owns this Work a question only they can answer (a choice, a missing fact, an access you lack), instead of guessing. Ask it, then end your turn: their reply starts the next one, in the same session. A later call replaces the question. options: up to 5 short answers the tracker may show as buttons.",
  inputSchema: schema(
    { question: string, options: { type: "array", items: string, maxItems: 5 } },
    ["question"],
  ),
};
const verificationTool: ExecutionTool = {
  name: "run_verification",
  description:
    "Run the administrator-configured checks (tests, lint, build) for an attached checkout. Overlord executes them and records authoritative results with the commit SHA; this is not self-reported. Commit first: checks run on a fresh copy of HEAD (setup commands first), so uncommitted, untracked and ignored files are not included. When verification is required, PRs are denied unless every check passed on the current commit.",
  inputSchema: schema({ checkoutId: string }, ["checkoutId"]),
};
/** The item the Work comes from, or null when there is none to link (`ProviderRegistry.sourceLink`). */
type SourceResolver = (work: Work) => ReturnType<ProviderRegistry["sourceLink"]>;

export interface WorkToolStores {
  uow: UnitOfWork;
  works: Pick<WorkRepository, "getWork" | "saveWorkState">;
  executions: Pick<ExecutionRepository, "getExecution">;
}

export interface WorkToolsOptions {
  stores: WorkToolStores;
  resources: EnvironmentService;
  scheduler: () => ExecutionScheduler;
  source: SourceResolver;
  checks?: EnvironmentChecks;
  /** Why publishing (push, PR, GitHub credentials) may not happen for this Work now (`publish` step), or null. */
  publishBlocked?: (work: Work, repository?: string) => string | null;
  knowledge?: KnowledgeStore;
  publication?: (
    executionId: string,
    checkoutId: string,
    signal: AbortSignal,
  ) => Promise<RepositoryCheckout>;
  plans?: Pick<SqliteTaskRepository, "getPlan" | "editPlan" | "flagForRequirement">;
  requirements?: Pick<SqliteRequirementRepository, "list" | "propose" | "update">;
  /** Why an edit may not assign these agents to Tasks (registry and Profile), or null. */
  agentProblem?: (operations: PlanOperation[], work: Work) => string | null;
  /** The agents a plan edit may assign to Tasks of this Work (registry and Profile). */
  agents?: (work: Work) => AssignableAgent[];
  /** Why the `pr` step may not run for this Work now (ADR 0016), or null. */
  prBlocked?: (work: Work, repository?: string) => string | null;
  clock?: () => number;
}

/** Context comes from execution grant, never an issue ID or provider token supplied by model. */
export class WorkTools {
  private readonly stores: WorkToolStores;
  private readonly resources: EnvironmentService;
  private readonly scheduler: () => ExecutionScheduler;
  private readonly source: SourceResolver;
  private readonly checks?: WorkToolsOptions["checks"];
  private readonly publishBlocked?: WorkToolsOptions["publishBlocked"];
  private readonly knowledge?: WorkToolsOptions["knowledge"];
  private readonly publication?: WorkToolsOptions["publication"];
  private readonly plans?: WorkToolsOptions["plans"];
  private readonly requirements?: WorkToolsOptions["requirements"];
  private readonly agentProblem?: WorkToolsOptions["agentProblem"];
  private readonly agents?: WorkToolsOptions["agents"];
  private readonly prBlocked?: WorkToolsOptions["prBlocked"];
  private readonly clock?: WorkToolsOptions["clock"];
  constructor(options: WorkToolsOptions) {
    this.stores = options.stores;
    this.resources = options.resources;
    this.scheduler = options.scheduler;
    this.source = options.source;
    this.checks = options.checks;
    this.publishBlocked = options.publishBlocked;
    this.knowledge = options.knowledge;
    this.publication = options.publication;
    this.plans = options.plans;
    this.requirements = options.requirements;
    this.agentProblem = options.agentProblem;
    this.agents = options.agents;
    this.prBlocked = options.prBlocked;
    this.clock = options.clock;
  }
  private offered(): OfferedTool[] {
    const always = (tool: ExecutionTool): OfferedTool => ({ tool });
    const checks = this.checks;
    return [
      ...progressTools.map(always),
      ...(checks
        ? [
            {
              tool: verificationTool,
              when: "Only when the Work has checks to run",
              applies: (work: Work) => checks.hasVerification(work),
            },
          ]
        : []),
      ...(this.plans ? [always(editPlanTool)] : []),
      ...(this.requirements ? requirementTools.map(always) : []),
      ...(this.knowledge ? [always(noteTool)] : []),
      always(askTool),
      always(pullRequestTool),
    ];
  }
  list(work: Work): ExecutionTool[] {
    return this.offered()
      .filter(({ applies }) => !applies || applies(work))
      .map(({ tool }) => tool);
  }
  /** Every tool an execution may be given, whatever its Work. */
  catalog(): CatalogTool[] {
    return this.offered().map(({ tool, when }) => ({ ...tool, ...(when && { when }) }));
  }
  private work(id: string) {
    const active = activeExecution(this.stores, id, this.clock);
    if (!active) throw new ExecutionFailure("policy_denied", "Active execution required");
    return active.work;
  }
  async call(
    executionId: string,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const work = this.work(executionId);
    const tool = this.list(work).find((item) => item.name === name);
    if (!tool) throw new ExecutionFailure("policy_denied", "Tool unavailable in this Work context");
    if (Object.keys(args).some((key) => !(key in tool.inputSchema.properties)))
      throw new Error("Unknown tool argument");
    const field = (key: string, required = true, max = 20000, empty = false) => {
      const value = args[key];
      if (value === undefined && !required) return undefined;
      if (typeof value !== "string" || (!empty && !value.trim()) || value.length > max)
        throw new Error("Invalid " + key);
      return value;
    };
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    if (name === "get_work_progress")
      return {
        verifications: work.verifications ?? [],
        ...(this.plans && { tasks: this.plans.getPlan(work.id) }),
        ...(this.agents && { agents: this.agents(work) }),
        ...(this.requirements && { requirements: this.requirements.list(work.id) }),
      };
    if (name === "propose_requirements") {
      const items = args.items;
      if (!Array.isArray(items) || !items.length || items.some((item) => typeof item !== "string"))
        throw new Error("Invalid items");
      try {
        const list = this.requirements!.propose(
          work.id,
          (items as string[]).map((text) => ({ text })),
          new Date().toISOString(),
        );
        return { ok: true, requirements: list, warnings: requirementWarnings(list) };
      } catch (error) {
        if (error instanceof RequirementError)
          return { ok: false, code: error.code, message: error.message };
        throw error;
      }
    }
    if (name === "update_requirement") {
      const id = field("id", true, 80);
      const status = args.status;
      if (status !== undefined && status !== "open" && status !== "done")
        throw new Error("Invalid status");
      const refs = args.checkRefs;
      if (
        refs !== undefined &&
        (!Array.isArray(refs) || refs.some((ref) => typeof ref !== "string"))
      )
        throw new Error("Invalid checkRefs");
      const now = new Date().toISOString();
      try {
        const list = updateRequirementAndFlag(
          { uow: this.stores.uow, requirements: this.requirements!, plans: this.plans },
          work.id,
          id!,
          {
            ...(args.text !== undefined && { text: field("text", true, 1000)! }),
            ...(status !== undefined && { status }),
            ...(args.evidence !== undefined && { evidence: field("evidence", true, 2000)! }),
            ...(refs !== undefined && { checkRefs: refs as string[] }),
          },
          "agent",
          now,
        );
        return { ok: true, requirements: list, warnings: requirementWarnings(list) };
      } catch (error) {
        if (error instanceof RequirementError)
          return { ok: false, code: error.code, message: error.message };
        throw error;
      }
    }
    if (name === "edit_plan") {
      const revision = args.expectedRevision;
      if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0)
        throw new Error("Invalid expectedRevision");
      const operations = parsePlanOperations(args.operations);
      const problem = this.agentProblem?.(operations, work);
      if (problem) return { ok: false, code: "agent_not_allowed", message: problem };
      try {
        return {
          ok: true,
          plan: this.plans!.editPlan(work.id, revision, operations, new Date().toISOString()),
        };
      } catch (error) {
        if (error instanceof PlanError)
          return { ok: false, code: error.code, message: error.message, plan: error.plan ?? null };
        throw error;
      }
    }
    if (name === "ask_owner") {
      const text = field("question", true, 2000)!.trim();
      const options = args.options ?? [];
      if (
        !Array.isArray(options) ||
        options.length > 5 ||
        options.some((item) => typeof item !== "string" || !item.trim() || item.length > 80)
      )
        throw new Error("Invalid options");
      return this.stores.uow.transaction(() => {
        const fresh = this.work(executionId);
        fresh.question = {
          text,
          options: (options as string[]).map((item) => item.trim()),
          executionId,
          askedAt: new Date().toISOString(),
        };
        this.stores.works.saveWorkState(fresh);
        return { asked: true, next: "End your turn now; the owner's reply starts the next one." };
      });
    }
    if (name === "remember_note") {
      const note = field("note", true, 1500);
      const repository = field("repository", false, 200)?.trim().toLowerCase();
      if (/(?:token|secret|password|api[_-]?key)\s*[:=]/i.test(note!))
        throw new Error("Notes must not contain secrets");
      const checkouts = this.resources.workspace(work.id)?.repositories ?? [];
      if (
        !checkouts.some(
          (entry) => entry.status === "ready" && entry.fullName.toLowerCase() === repository,
        )
      )
        throw new ExecutionFailure(
          "policy_denied",
          "repository must be the owner/name of a repository checked out in this Work",
        );
      const saved = this.knowledge!.add({
        repository,
        text: note!,
        source: "agent",
        workId: work.id,
      });
      return { saved: saved.id };
    }
    if (name === "record_verification") {
      const command = field("command", true, 2048)!,
        status = field("status", true, 16)!,
        summary = field("summary", true, 4000)!;
      if (!["passed", "failed", "not_run"].includes(status))
        throw new Error("Invalid verification status");
      return this.stores.uow.transaction(() => {
        signal.throwIfAborted();
        const fresh = this.work(executionId);
        const id = hash(JSON.stringify({ executionId, command, status, summary }));
        const existing = fresh.verifications?.find((check) => check.id === id);
        if (existing) return existing;
        const check = {
          id,
          executionId,
          command,
          status: status as "passed" | "failed" | "not_run",
          summary,
          recordedAt: new Date().toISOString(),
        };
        (fresh.verifications ??= []).push(check);
        this.stores.works.saveWorkState(fresh);
        return check;
      });
    }
    const perform = (kind: string, attributes: Record<string, string>, key: string) =>
      this.scheduler().performAction(
        executionId,
        {
          ...ownResource(work),
          kind,
          attributes,
          idempotencyKey: executionId + ":" + key,
        },
        signal,
      );
    if (name === "run_verification")
      return this.checks!.verify(executionId, field("checkoutId", true, 128)!, signal);
    if (name === "create_pull_request") {
      const checkoutId = field("checkoutId", true, 128)!;
      const found = this.resources
        .workspace(work.id)
        ?.repositories?.find((item) => item.id === checkoutId);
      if (!found || found.status !== "ready") throw new Error("Checkout not ready");
      let checkout: RepositoryCheckout = found;
      const blocked =
        this.publishBlocked?.(work, found.fullName) ?? this.prBlocked?.(work, found.fullName);
      if (blocked) throw new Error(blocked);
      // The agent pushes natively; Overlord only confirms the remote branch equals HEAD
      // and that every new commit is authored and committed by the App bot.
      if (this.publication) checkout = await this.publication(executionId, checkoutId, signal);
      if (!checkout.publishedHead || checkout.publishedHead === checkout.initialHead)
        throw new Error(
          "Checkout must contain published changes: commit, then git push the assigned branch",
        );
      await this.checks?.assertVerified(executionId, checkout, signal);
      const title = field("title", true, 256)!,
        body = field("body", true, 30000)!;
      const source = await this.source(work);
      signal.throwIfAborted();
      this.work(executionId);
      const receipt = await this.scheduler().performAction(
        executionId,
        {
          kind: "pull_request.ensure",
          integrationId: "github",
          target: { provider: "repository", type: "repository", id: checkout.repository },
          idempotencyKey: executionId + ":pull-request:" + checkout.id,
          attributes: {
            repository: checkout.repository,
            head: checkout.branch,
            base: checkout.ref,
            title:
              source && !title.includes(source.reference) ? source.reference + ": " + title : title,
            body:
              body +
              (source ? "\n\nRelated issue: [" + source.reference + "](" + source.url + ")" : ""),
          },
        },
        signal,
      );
      if (!receipt.url) throw new Error("PR delivery missing confirmed URL");
      const pr = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(receipt.url);
      if (pr)
        this.stores.uow.transaction(() => {
          const fresh = this.work(executionId);
          const known = fresh.pullRequests ?? [];
          if (!known.some((item) => item.url === receipt.url))
            fresh.pullRequests = [
              ...known,
              {
                url: receipt.url!,
                repository: pr[1].toLowerCase(),
                number: Number(pr[2]),
                openedAt: new Date().toISOString(),
              },
            ];
          this.stores.works.saveWorkState(fresh);
        });
      if (source) {
        try {
          await perform(
            "resource.link",
            { url: receipt.url, title: source.reference + " · Pull request" },
            // Part of the delivery key: it must not change for a released provider.
            work.resource.provider + "-link:" + hash(receipt.url),
          );
        } catch (error) {
          throw new Error(
            "PR created: " +
              receipt.url +
              ". " +
              source.provider +
              " link failed: " +
              (error instanceof Error ? error.message : "unknown error") +
              ". Retry same create_pull_request arguments to complete link.",
          );
        }
      }
      return { ...receipt, linkedToSource: !!source };
    }
    throw new Error("Unknown tool");
  }
}
