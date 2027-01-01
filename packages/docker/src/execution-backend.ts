import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, posix, relative, resolve } from "node:path";
import { realpath, stat } from "node:fs/promises";
import { environmentPayload, run } from "@overlord/core";
import {
  blueprintCreateArguments,
  blueprintDockerfile,
  blueprintTag,
  cacheVolumeName,
} from "./blueprint.js";
import {
  EnvironmentError,
  InvalidEnvironmentDefinition,
  type EnvironmentInstance,
  type EnvironmentBlueprint,
  type EnvironmentDefinition,
  type ReadinessCheck,
  type WorkspaceInstance,
} from "@overlord/core/domain";
import type {
  StageReporter,
  Command,
  EnvironmentSpec,
  ExecutionBackend,
} from "@overlord/core/application";
import { killScript, startScript } from "./exec.js";

export type DockerCommand = (
  args: string[],
  signal: AbortSignal,
  input?: string,
  onLine?: (line: string) => void,
) => Promise<{ exitCode: number; output: string }>;
export interface DockerBackendOptions {
  /** A function is asked at each use, so a change applies to the next allocation. */
  allowNetworkEgress?: boolean | (() => boolean);
  backendKey?: string;
  /** Proves the daemon sees the paths Overlord mounts (remote worker); becomes the backend preflight. */
  sharedPathProbe?: (signal: AbortSignal) => Promise<ReadinessCheck[]>;
  mountResolver?: (workspace: WorkspaceInstance, signal: AbortSignal) => Promise<string>;
  /** Makes sure a bundled base image exists before a derived image is built from it. */
  prepareBase?: (blueprint: EnvironmentBlueprint, signal: AbortSignal) => Promise<void>;
}
interface InspectedContainer {
  Id: string;
  State: { Running: boolean; Health?: { Status: string } };
  Config: { Labels: Record<string, string> | null };
}
const ownerLabel = "io.overlord.v2.owner";
const metadataLabel = "io.overlord.v2.instance";
/**
 * argv: sentinel executable args... ; stdin: environmentPayload(). The shell reads a pipe one byte
 * at a time, so whatever follows the sentinel is still there for the command.
 */
const environmentScript = `
sentinel=$1; shift
assignments=
while IFS= read -r line; do
  [ "$line" = "$sentinel" ] && break
  assignments="$assignments$line
"
done
eval "$assignments"
exec "$@"
`;

/** Compute only: no Git checkout, Work routing, Linear concepts or runtime protocol. */
export class DockerExecutionBackend implements ExecutionBackend {
  private readonly command: DockerCommand;
  private readonly native: boolean;
  readonly preflight?: (signal: AbortSignal) => Promise<ReadinessCheck[]>;
  constructor(
    private readonly owner: string,
    private readonly workspaceRoot: string,
    command?: DockerCommand,
    private readonly optionsPolicy: DockerBackendOptions = {},
  ) {
    this.command =
      command ?? ((args, signal, input, onLine) => run("docker", args, { signal, input, onLine }));
    this.native = command === undefined;
    this.preflight = optionsPolicy.sharedPathProbe;
    if (!owner || /[\r\n\0]/.test(owner))
      throw new EnvironmentError("policy_denied", "Backend owner required");
  }
  validateDefinition(definition: EnvironmentDefinition): string[] {
    const extra = Object.keys(definition.configuration ?? {}).filter((key) => key !== "user");
    return extra.length
      ? [
          `Settings no longer supported: ${extra.join(", ")}. The image belongs in the blueprint; only user remains in configuration.`,
        ]
      : [];
  }
  private readonly builds = new Map<string, Promise<void>>();
  /**
   * Makes sure the blueprint's derived image exists (and, with `refresh`, is younger than
   * maxAgeHours). Builds are single-flight and outlive the caller's signal, so a slow first build
   * is not lost when one allocation times out: the next attempt finds it ready.
   */
  async prepareImage(
    blueprint: EnvironmentBlueprint,
    signal: AbortSignal,
    options: { refresh?: boolean; now?: number } = {},
  ): Promise<void> {
    const tag = blueprintTag(blueprint);
    let build = this.builds.get(tag);
    if (!build) {
      build = (async () => {
        await this.optionsPolicy.prepareBase?.(blueprint, signal);
        const inspected = await this.command(
          [
            "image",
            "inspect",
            "--format",
            '{{.Created}} {{index .Config.Labels "overlord.base"}}',
            tag,
          ],
          AbortSignal.timeout(30000),
        );
        const [createdText, builtOn] =
          inspected.exitCode === 0 ? inspected.output.trim().split(" ") : [];
        const created = createdText ? Date.parse(createdText) : NaN;
        const age = (options.now ?? Date.now()) - created;
        // The tag only hashes the blueprint, so a rebuilt base image must invalidate the derived
        // one: compare the base id recorded at build time with the base as it is now. A base that
        // is not local (registry image) has no id to compare and is left to maxAgeHours.
        const base = await this.command(
          ["image", "inspect", "--format", "{{.Id}}", blueprint.base],
          AbortSignal.timeout(30000),
        );
        const baseId = base.exitCode === 0 ? base.output.trim() : "";
        const baseChanged = Number.isFinite(created) && !!baseId && builtOn !== baseId;
        if (
          Number.isFinite(created) &&
          !baseChanged &&
          !(options.refresh && age > (blueprint.maxAgeHours ?? 168) * 3_600_000)
        )
          return;
        // Dockerfile on stdin: no build context, so it also works against a remote docker socket.
        const built = await this.command(
          [
            "build",
            // Refreshing an old image: a registry base is pulled again; a base that only exists
            // locally cannot be pulled, so its layers are rebuilt without the cache instead.
            ...(Number.isFinite(created) && !baseChanged
              ? baseId
                ? ["--no-cache"]
                : ["--pull"]
              : []),
            ...(baseId ? ["--label", `overlord.base=${baseId}`] : []),
            "-t",
            tag,
            "-",
          ],
          AbortSignal.timeout(3_600_000),
          blueprintDockerfile(blueprint),
        );
        if (built.exitCode !== 0) {
          const tail = (built.output ?? "").trim().split("\n").slice(-15).join("\n");
          throw new EnvironmentError(
            "infrastructure",
            `Environment image build failed (${tag})${tail ? `:\n${tail}` : ""}`,
          );
        }
      })().finally(() => this.builds.delete(tag));
      this.builds.set(tag, build);
    }
    const aborted = new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );
    await Promise.race([build, aborted]);
  }
  /**
   * Read-only look at the environment image: is it built, is it current with its base, and which of
   * the given tools are missing from it. Nothing is built or created; used before an agent spawns.
   */
  async checkImage(
    blueprint: EnvironmentBlueprint,
    tools: readonly string[],
    signal: AbortSignal,
  ): Promise<{ state: "missing" | "stale" | "building" | "ready"; missing: string[] }> {
    const tag = blueprintTag(blueprint);
    if (this.builds.has(tag)) return { state: "building", missing: [] };
    const inspected = await this.command(
      ["image", "inspect", "--format", '{{index .Config.Labels "overlord.base"}}', tag],
      signal,
    );
    if (inspected.exitCode !== 0) return { state: "missing", missing: [] };
    const base = await this.command(
      ["image", "inspect", "--format", "{{.Id}}", blueprint.base],
      signal,
    );
    const baseId = base.exitCode === 0 ? base.output.trim() : "";
    if (baseId && inspected.output.trim() !== baseId) return { state: "stale", missing: [] };
    const probe = await this.command(
      [
        "run",
        "--rm",
        "--entrypoint",
        "sh",
        tag,
        "-c",
        `for t in ${tools.map((tool) => JSON.stringify(tool)).join(" ")}; do command -v "$t" >/dev/null 2>&1 || echo "$t"; done`,
      ],
      signal,
    );
    return {
      state: "ready",
      missing: probe.exitCode === 0 ? probe.output.split("\n").filter(Boolean) : [...tools],
    };
  }
  /**
   * Removes the derived images no blueprint in `keep` uses, each after its cache volume. Neither is forced, so
   * Docker refuses what a container still uses: it is left for a later pass.
   */
  async pruneImages(keep: readonly EnvironmentBlueprint[], signal: AbortSignal): Promise<string[]> {
    const kept = new Set([...keep.map(blueprintTag), ...this.builds.keys()]);
    const listed = await this.checked(
      ["image", "ls", "--format", "{{.Repository}}:{{.Tag}}", "overlord-blueprint"],
      signal,
    );
    const removed: string[] = [];
    for (const tag of listed.output.split(/\r?\n/)) {
      if (!/^overlord-blueprint:[0-9a-f]{12}$/.test(tag) || kept.has(tag)) continue;
      // The volume first: its name is derived from the tag, which is lost with the image.
      const volume = cacheVolumeName(this.owner, tag);
      const dropped = await this.invoke(["volume", "rm", volume], signal);
      if (dropped.exitCode !== 0 && !/no such volume/i.test(dropped.output)) continue;
      if ((await this.invoke(["image", "rm", tag], signal)).exitCode === 0) removed.push(tag);
    }
    return removed;
  }
  capabilities() {
    return {
      exec: true,
      blueprint: "required" as const,
      persistentVolume: true,
      cancellation: true,
      browser: true,
    };
  }
  configurationKey(definition: EnvironmentDefinition): string {
    return JSON.stringify({ enforcementVersion: 3, ...this.options(definition) });
  }

  async provision(
    spec: EnvironmentSpec,
    signal: AbortSignal,
    stage?: StageReporter,
  ): Promise<EnvironmentInstance> {
    signal.throwIfAborted();
    if (
      !spec.instanceId ||
      !spec.fingerprint ||
      !spec.scope.key ||
      !spec.scope.tenantId ||
      !Number.isFinite(Date.parse(spec.expiresAt)) ||
      Date.parse(spec.expiresAt) <= Date.now()
    )
      throw new EnvironmentError(
        "policy_denied",
        "Valid unexpired environment identity and scope required",
      );
    const options = this.options(spec.definition);
    stage?.("Prepare image");
    await this.prepareImage(spec.definition.blueprint!, signal);
    stage?.("Start container");
    const workspace = this.optionsPolicy.mountResolver
      ? await this.optionsPolicy.mountResolver(spec.workspace, signal)
      : await this.validateWorkspace(spec.workspace.location);
    const name = this.name(spec.instanceId);
    const expected: EnvironmentInstance = {
      id: spec.instanceId,
      backend: this.optionsPolicy.backendKey ?? "docker",
      providerResourceId: "",
      definitionId: spec.definition.id,
      definitionVersion: spec.definition.version,
      fingerprint: spec.fingerprint,
      scope: spec.scope,
      state: "ready",
      createdAt: new Date().toISOString(),
      expiresAt: spec.expiresAt,
    };
    let container = await this.inspectContainer(name, signal);
    if (!container) {
      const result = await this.invoke(
        [
          "create",
          "--name",
          name,
          "--label",
          `${ownerLabel}=${this.owner}`,
          "--label",
          `${metadataLabel}=${JSON.stringify(expected)}`,
          "--network",
          options.network,
          "--read-only",
          "--cap-drop",
          "ALL",
          "--security-opt",
          "no-new-privileges",
          "--pids-limit",
          "256",
          "--cpus",
          options.cpus,
          "--memory",
          options.memory,
          "--user",
          options.user,
          ...blueprintCreateArguments(this.owner, options.blueprint),
          "--mount",
          `type=bind,src=${workspace},dst=/workspace`,
          "--workdir",
          "/workspace",
          "--tmpfs",
          "/tmp:rw,nosuid,nodev,size=268435456",
          "--entrypoint",
          "/bin/sh",
          options.image,
          "-c",
          'remaining=$(($1 - $(date +%s))); [ "$remaining" -gt 0 ] && exec sleep "$remaining"',
          "overlord",
          String(Math.ceil(Date.parse(spec.expiresAt) / 1000)),
        ],
        signal,
      );
      // Includes create success followed by a transport failure or concurrent idempotent create.
      container = await this.inspectContainer(name, signal);
      if (!container)
        throw new EnvironmentError("infrastructure", `Docker create failed (${result.exitCode})`);
    }
    this.owned(container, expected);
    if (!container.State.Running) {
      await this.checked(["start", container.Id], signal);
      container = await this.inspectContainer(container.Id, signal);
      if (!container)
        throw new EnvironmentError(
          "infrastructure",
          "Docker environment disappeared during provisioning",
        );
    }
    const instance = this.owned(container, expected);
    if (instance.state !== "ready")
      throw new EnvironmentError("infrastructure", "Docker environment is unhealthy");
    return instance;
  }

  async inspect(instance: EnvironmentInstance, signal: AbortSignal): Promise<EnvironmentInstance> {
    const container = await this.inspectContainer(
      instance.providerResourceId || this.name(instance.id),
      signal,
    );
    return container ? this.owned(container, instance) : { ...instance, state: "terminated" };
  }

  async exec(instance: EnvironmentInstance, command: Command, signal: AbortSignal) {
    signal.throwIfAborted();
    const observed = await this.inspect(instance, signal);
    if (observed.state !== "ready")
      throw new EnvironmentError("not_found", "Docker environment is not running");
    const cwd = posix.normalize(command.cwd);
    if (cwd !== "/workspace" && !cwd.startsWith("/workspace/"))
      throw new EnvironmentError("policy_denied", "Command cwd must stay inside workspace");
    if (
      !command.executable ||
      command.executable.startsWith("-") ||
      /[\0\r\n]/.test(command.executable)
    )
      throw new EnvironmentError("policy_denied", "Invalid executable");
    const entries = Object.entries(command.environment);
    for (const [key, value] of entries)
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || value.includes("\0"))
        throw new EnvironmentError("policy_denied", "Invalid command environment");
    let argv = [command.executable, ...command.args];
    let input = command.input;
    if (entries.length) {
      const sentinel = `__OVERLORD_END_${randomUUID().replaceAll("-", "")}__`;
      argv = ["/bin/sh", "-c", environmentScript, "overlord", sentinel, ...argv];
      input = environmentPayload(command.environment, sentinel, input);
    }
    const pidfile = `/tmp/overlord-exec-${randomUUID()}`;
    argv = ["/bin/sh", "-c", startScript, "overlord", pidfile, ...argv];
    const args = ["exec", "--workdir", cwd];
    if (input !== undefined) args.push("--interactive");
    try {
      return await this.invoke(
        [...args, "--", observed.providerResourceId, ...argv],
        signal,
        input,
        command.onLine,
      );
    } catch (error) {
      if (signal.aborted) await this.cancel(instance, observed.providerResourceId, pidfile);
      throw error;
    }
  }

  /** Cancel = kill the processes; the container is removed only if even that fails. */
  private async cancel(instance: EnvironmentInstance, container: string, pidfile: string) {
    const killed = await this.invoke(
      ["exec", "--", container, "/bin/sh", "-c", killScript, "overlord", pidfile],
      AbortSignal.timeout(30_000),
    ).then(
      (result) => result.exitCode === 0,
      () => false,
    );
    if (!killed) await this.destroy(instance, AbortSignal.timeout(30_000));
  }

  async destroy(instance: EnvironmentInstance, signal: AbortSignal): Promise<void> {
    const container = await this.inspectContainer(
      instance.providerResourceId || this.name(instance.id),
      signal,
    );
    if (!container) return;
    this.owned(container, instance);
    const result = await this.invoke(["rm", "--force", container.Id], signal);
    if (result.exitCode !== 0 && (await this.inspectContainer(container.Id, signal)))
      throw new EnvironmentError("infrastructure", "Docker environment removal failed");
  }

  async listManaged(signal: AbortSignal): Promise<EnvironmentInstance[]> {
    const result = await this.checked(
      ["ps", "--all", "--filter", `label=${ownerLabel}=${this.owner}`, "--format", "{{.ID}}"],
      signal,
    );
    const instances: EnvironmentInstance[] = [];
    for (const id of result.output.split(/\r?\n/).filter(Boolean)) {
      const container = await this.inspectContainer(id, signal);
      if (container) instances.push(this.owned(container));
    }
    return instances;
  }

  private name(id: string) {
    return `overlord-v2-${createHash("sha256").update(this.owner).digest("hex").slice(0, 12)}-${createHash("sha256").update(id).digest("hex").slice(0, 24)}`;
  }
  private options(definition: EnvironmentDefinition) {
    if (definition.backend !== (this.optionsPolicy.backendKey ?? "docker"))
      throw new EnvironmentError("unsupported_capability", "Environment backend is not Docker");
    const config = definition.configuration;
    // The blueprint is the only definition of the toolchain. The old format's `image` key has no
    // effect and is ignored, so Work created before the change still runs instead of failing on a
    // dead setting. Anything else (e.g. privileges, mounts) is never silently accepted.
    const unsupported = Object.keys(config).filter((key) => key !== "user" && key !== "image");
    if (unsupported.length)
      throw new InvalidEnvironmentDefinition(
        "unsupported_capability",
        `Docker environments are defined by their blueprint; configuration accepts only user (remove: ${unsupported.join(", ")}).`,
      );
    const blueprint = definition.blueprint;
    if (!blueprint)
      throw new InvalidEnvironmentDefinition(
        "policy_denied",
        "Docker environment requires a blueprint",
      );
    const image = blueprintTag(blueprint);
    const cpus = blueprint.cpus ?? "2";
    const memory = blueprint.memory ?? "4g";
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    const user = config.user ?? (uid && gid !== undefined ? `${uid}:${gid}` : "1000:1000");
    if (
      !/^\d+(\.\d+)?$/.test(cpus) ||
      Number(cpus) <= 0 ||
      Number(cpus) > 64 ||
      !/^[1-9]\d*[mg]$/i.test(memory) ||
      !/^[1-9]\d*:\d+$/.test(user)
    )
      throw new EnvironmentError(
        "policy_denied",
        "Invalid Docker resource limits or non-root user",
      );
    const { allowNetworkEgress } = this.optionsPolicy;
    if (
      definition.network === "egress" &&
      !(typeof allowNetworkEgress === "function" ? allowNetworkEgress() : allowNetworkEgress)
    )
      throw new EnvironmentError("policy_denied", "Docker network egress is not authorized");
    return {
      image,
      cpus,
      memory,
      user,
      network: definition.network === "egress" ? "bridge" : "none",
      blueprint: {
        base: blueprint.base,
        initialize: blueprint.initialize,
        env: blueprint.env,
        cache: blueprint.cache,
      },
    };
  }
  private async validateWorkspace(location: string) {
    const root = await realpath(this.workspaceRoot);
    const target = await realpath(location);
    const child = relative(root, target);
    if (
      !child ||
      child.startsWith("..") ||
      isAbsolute(child) ||
      target !== resolve(location) ||
      !(await stat(target)).isDirectory() ||
      target.includes(",")
    )
      throw new EnvironmentError(
        "policy_denied",
        "Docker workspace mount escapes configured root or has unsupported path",
      );
    return target;
  }
  private owned(
    container: InspectedContainer,
    expected?: EnvironmentInstance,
  ): EnvironmentInstance {
    if (container.Config.Labels?.[ownerLabel] !== this.owner)
      throw new EnvironmentError(
        "policy_denied",
        "Docker resource is owned by another installation",
      );
    let metadata: EnvironmentInstance;
    try {
      metadata = JSON.parse(container.Config.Labels[metadataLabel]) as EnvironmentInstance;
    } catch {
      throw new EnvironmentError("infrastructure", "Docker resource metadata is invalid");
    }
    if (
      !metadata.id ||
      metadata.backend !== (this.optionsPolicy.backendKey ?? "docker") ||
      !metadata.scope ||
      !metadata.fingerprint ||
      !Number.isFinite(Date.parse(metadata.expiresAt))
    )
      throw new EnvironmentError("infrastructure", "Docker resource metadata is invalid");
    if (
      expected &&
      (metadata.id !== expected.id ||
        metadata.fingerprint !== expected.fingerprint ||
        JSON.stringify(metadata.scope) !== JSON.stringify(expected.scope))
    )
      throw new EnvironmentError(
        "policy_denied",
        "Docker resource identity/configuration mismatch",
      );
    return {
      ...metadata,
      providerResourceId: container.Id,
      state:
        container.State.Running &&
        (!container.State.Health || container.State.Health.Status === "healthy")
          ? "ready"
          : "unhealthy",
    };
  }
  private async inspectContainer(
    id: string,
    signal: AbortSignal,
  ): Promise<InspectedContainer | null> {
    const result = await this.invoke(["inspect", "--type", "container", id], signal);
    if (result.exitCode !== 0) {
      if (/No such (object|container)/i.test(result.output)) return null;
      throw new EnvironmentError("infrastructure", "Docker inspection failed");
    }
    try {
      const containers = JSON.parse(result.output) as InspectedContainer[];
      const container = containers[0];
      if (!container?.Id || !container.State || !container.Config)
        throw new Error("Invalid inspect result");
      return container;
    } catch {
      throw new EnvironmentError("infrastructure", "Invalid Docker inspection response");
    }
  }
  private async invoke(
    args: string[],
    signal: AbortSignal,
    input?: string,
    onLine?: (line: string) => void,
  ) {
    try {
      if (this.native) {
        const context =
          process.env.DOCKER_CONTEXT || !process.env.DOCKER_HOST
            ? await this.command(
                ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
                signal,
              )
            : { exitCode: 0, output: process.env.DOCKER_HOST! };
        if (context.exitCode !== 0)
          throw new EnvironmentError("infrastructure", "Docker context inspection failed");
        if (!/^(unix|npipe):\/\//.test(context.output.trim()))
          throw new EnvironmentError(
            "unsupported_capability",
            "Docker v2 bind workspaces require a local Unix/npipe endpoint",
          );
      }
      return await this.command(args, signal, input, onLine);
    } catch (error) {
      if (signal.aborted || error instanceof EnvironmentError) throw error;
      throw new EnvironmentError("infrastructure", "Docker command transport failed");
    }
  }
  private async checked(args: string[], signal: AbortSignal) {
    const result = await this.invoke(args, signal);
    if (result.exitCode !== 0)
      throw new EnvironmentError("infrastructure", `Docker operation failed (${result.exitCode})`);
    return result;
  }
}
