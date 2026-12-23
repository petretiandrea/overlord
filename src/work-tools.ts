import { createHash } from "node:crypto";
import type { EnvironmentService, ExecutionScheduler } from "@overlord/core/application";
import type { SqliteExecutionRepository } from "@overlord/core/adapters/sqlite-executions";
import {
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
import type { LinearClient } from "@overlord/linear";
import type { EnvironmentChecks } from "./checks.js";
import type { PlanApproval } from "./approval.js";
import type { KnowledgeStore } from "./knowledge.js";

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
    description: "Read this Work's durable plan and verification results across turns.",
    inputSchema: schema({}),
  },
  {
    name: "update_work_plan",
    description:
      "Maintain plan for multi-step work. Record actual progress; use pending, in_progress or completed for each step. Replaces current plan, preserving Work and files.",
    inputSchema: schema(
      {
        explanation: string,
        steps: {
          type: "array",
          minItems: 1,
          maxItems: 30,
          items: {
            type: "object",
            properties: {
              title: string,
              status: { type: "string", enum: ["pending", "in_progress", "completed"] },
            },
            required: ["title", "status"],
            additionalProperties: false,
          },
        },
      },
      ["steps"],
    ),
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
    "Edit the Task plan of this Work with operations (add_task, update_task, remove_task, set_depends_on, set_agent). Pass the revision you read; if the plan changed meanwhile the call is rejected with stale_revision and the current plan, so re-read and retry. Tasks are session-sized units with dependencies; a Task becomes ready when its dependencies are done. When you finish a Task, record a short outcome with update_task (what you did and what dependents need to know): dependents receive that summary instead of your transcript.",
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
    "Create or find PR for an attached, published checkout. Returns actual GitHub URL immediately. For Linear Work, also attaches PR to issue. Commit and git push the assigned branch first; Overlord verifies the push and that commits are by the App bot.",
  inputSchema: schema({ checkoutId: string, title: string, body: string }, [
    "checkoutId",
    "title",
    "body",
  ]),
};
const noteTool: ExecutionTool = {
  name: "remember_note",
  description:
    "Save a durable, short fact about a repository for FUTURE Works (build/test commands, conventions, pitfalls). Not for task status. Notes are shown to later agents as unverified hints. Never include secrets.",
  inputSchema: schema({ note: string, repository: string }, ["note"]),
};
const approvalTool: ExecutionTool = {
  name: "request_plan_approval",
  description:
    "Ask the user to approve your plan before publishing. Call update_work_plan first, then this tool, then END YOUR TURN and wait: publication (push, PR, GitHub credentials) stays blocked until a human approves. A rejection returns with their note in the next turn.",
  inputSchema: schema({ summary: string }, ["summary"]),
};
const verificationTool: ExecutionTool = {
  name: "run_verification",
  description:
    "Run the administrator-configured checks (tests, lint, build) for an attached checkout. Overlord executes them and records authoritative results with the commit SHA; this is not self-reported. Commit first. When verification is required, PRs are denied unless every check passed on the current commit.",
  inputSchema: schema({ checkoutId: string }, ["checkoutId"]),
};
type IssueClient = Pick<LinearClient, "getIssue">;

/** Context comes from execution grant, never an issue ID or provider token supplied by model. */
export class WorkTools {
  constructor(
    private readonly repository: SqliteExecutionRepository,
    private readonly resources: EnvironmentService,
    private readonly scheduler: () => ExecutionScheduler,
    private readonly linear: (work: Work) => Promise<IssueClient>,
    private readonly checks?: EnvironmentChecks,
    private readonly approval?: PlanApproval,
    private readonly knowledge?: KnowledgeStore,
    private readonly publication?: (
      executionId: string,
      checkoutId: string,
      signal: AbortSignal,
    ) => Promise<RepositoryCheckout>,
    private readonly plans?: SqliteTaskRepository,
    private readonly requirements?: SqliteRequirementRepository,
    /** Why an edit may not assign these agents to Tasks (registry and Profile), or null. */
    private readonly agentProblem?: (operations: PlanOperation[], work: Work) => string | null,
    /** Why the `pr` step may not run for this Work now (ADR 0016), or null. */
    private readonly prBlocked?: (work: Work) => string | null,
  ) {}
  list(_work: Work): ExecutionTool[] {
    return [
      ...progressTools,
      ...(this.checks?.hasVerification(_work) ? [verificationTool] : []),
      ...(this.approval?.required(_work) ? [approvalTool] : []),
      ...(this.plans ? [editPlanTool] : []),
      ...(this.requirements ? requirementTools : []),
      ...(this.knowledge ? [noteTool] : []),
      pullRequestTool,
    ];
  }
  private isLinearIssue(work: Work) {
    return (
      work.resource.provider === "linear" &&
      work.resource.type === "issue" &&
      work.integrationId.startsWith("linear:")
    );
  }
  private work(id: string) {
    const execution = this.repository.getExecution(id);
    const work = execution && this.repository.getWork(execution.workId);
    if (
      !work ||
      work.status !== "in_progress" ||
      execution?.status !== "running" ||
      execution.cancelRequested ||
      !execution.lease ||
      Date.parse(execution.lease.expiresAt) <= Date.now()
    )
      throw new ExecutionFailure("policy_denied", "Active execution required");
    return work;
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
        plan: work.plan ?? null,
        verifications: work.verifications ?? [],
        ...(this.plans && { tasks: this.plans.getPlan(work.id) }),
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
        const list = this.requirements!.update(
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
        // A changed requirement flags the Tasks that serve it; nothing is blocked.
        this.plans?.flagForRequirement(work.id, id!, now);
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
    if (name === "update_work_plan") {
      const explanation = field("explanation", false, 2000, true) ?? "";
      const steps = args.steps;
      if (!Array.isArray(steps) || !steps.length || steps.length > 30)
        throw new Error("Plan requires 1 to 30 steps");
      const validated = steps.map((step) => {
        if (
          !step ||
          typeof step !== "object" ||
          Array.isArray(step) ||
          Object.keys(step).some((key) => !["title", "status"].includes(key)) ||
          typeof step.title !== "string" ||
          !step.title.trim() ||
          step.title.length > 512 ||
          !["pending", "in_progress", "completed"].includes(step.status)
        )
          throw new Error("Invalid plan step");
        return {
          title: step.title.trim(),
          status: step.status as "pending" | "in_progress" | "completed",
        };
      });
      return this.repository.transaction(() => {
        signal.throwIfAborted();
        const fresh = this.work(executionId);
        fresh.plan = {
          revision: (fresh.plan?.revision ?? 0) + 1,
          executionId,
          updatedAt: new Date().toISOString(),
          explanation,
          steps: validated,
        };
        this.repository.saveWorkState(fresh);
        return fresh.plan;
      });
    }
    if (name === "remember_note") {
      const note = field("note", true, 1500);
      const repository = field("repository", false, 200)?.trim() || null;
      if (/(?:token|secret|password|api[_-]?key)\s*[:=]/i.test(note!))
        throw new Error("Notes must not contain secrets");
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
      return this.repository.transaction(() => {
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
        this.repository.saveWorkState(fresh);
        return check;
      });
    }
    const perform = (kind: string, attributes: Record<string, string>, key: string) =>
      this.scheduler().performAction(
        executionId,
        {
          kind,
          integrationId: work.integrationId,
          target: {
            provider: work.resource.provider,
            type: work.resource.type,
            id: work.resource.id,
          },
          attributes,
          idempotencyKey: executionId + ":" + key,
        },
        signal,
      );
    if (name === "request_plan_approval") {
      const summary = field("summary", true, 4000)!;
      return this.repository.transaction(() => {
        signal.throwIfAborted();
        const fresh = this.work(executionId);
        if (!fresh.plan?.steps.length)
          throw new Error("Define the plan with update_work_plan first");
        if (fresh.approval?.status === "approved") return fresh.approval;
        fresh.approval = {
          status: "pending",
          planRevision: fresh.plan.revision,
          requestedAt: new Date().toISOString(),
          note: summary,
        };
        this.repository.saveWorkState(fresh);
        return {
          ...fresh.approval,
          instruction: "Approval requested. End your turn now and wait.",
        };
      });
    }
    if (name === "run_verification")
      return this.checks!.verify(executionId, field("checkoutId", true, 128)!, signal);
    if (name === "create_pull_request") {
      const checkoutId = field("checkoutId", true, 128)!;
      const found = this.resources
        .workspace(work.id)
        ?.repositories?.find((item) => item.id === checkoutId);
      if (!found || found.status !== "ready") throw new Error("Checkout not ready");
      let checkout: RepositoryCheckout = found;
      const blocked = this.approval?.blocked(work) ?? this.prBlocked?.(work);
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
      const issue = this.isLinearIssue(work)
        ? await (await this.linear(work)).getIssue(work.resource.id)
        : null;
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
              issue && !title.includes(issue.identifier) ? issue.identifier + ": " + title : title,
            body:
              body +
              (issue ? "\n\nRelated issue: [" + issue.identifier + "](" + issue.url + ")" : ""),
          },
        },
        signal,
      );
      if (!receipt.url) throw new Error("PR delivery missing confirmed URL");
      const pr = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(receipt.url);
      if (pr)
        this.repository.transaction(() => {
          const fresh = this.work(executionId);
          const known = fresh.pullRequests ?? [];
          if (!known.some((item) => item.url === receipt.url))
            fresh.pullRequests = [
              ...known,
              {
                url: receipt.url!,
                repository: pr[1].toLowerCase(),
                number: Number(pr[2]),
              },
            ];
          this.repository.saveWorkState(fresh);
        });
      if (issue) {
        try {
          await perform(
            "resource.link",
            { url: receipt.url, title: issue.identifier + " · Pull request" },
            "linear-link:" + hash(receipt.url),
          );
        } catch (error) {
          throw new Error(
            "PR created: " +
              receipt.url +
              ". Linear link failed: " +
              (error instanceof Error ? error.message : "unknown error") +
              ". Retry same create_pull_request arguments to complete link.",
          );
        }
      }
      return { ...receipt, linkedToLinear: !!issue };
    }
    throw new Error("Unknown tool");
  }
}
