/**
 * What the engine and the console may know about an agent runtime without running it. Pure data: each
 * runtime package declares one descriptor, and the catalog of the registered ones is the only place a
 * runtime id is looked up.
 */

/** One agent setting a runtime accepts. A setting it does not declare is refused. */
export interface RuntimeSetting {
  key: string;
  label: string;
  /** When present, the only accepted values. */
  options?: readonly string[];
  /** Regular expression a free value must match. */
  pattern?: string;
  /** Values offered by the console; any value matching `pattern` is still accepted. */
  suggestions?: readonly string[];
}

/** How the owner connects the runtime's login from the console. */
export type RuntimeLoginMethod =
  | {
      /** A long-lived secret pasted by the owner. */
      kind: "token";
      /** Steps to obtain it, shown before the input. */
      steps: readonly string[];
    }
  | {
      /** The runtime's CLI prints a one-time code to type on the vendor's page. */
      kind: "device-code";
      url: string;
    };

export interface RuntimeDescriptor {
  /** Stored on agents and Works: never rename a released id. */
  id: string;
  name: string;
  /** The program the environment image must provide. */
  executable: string;
  settings: readonly RuntimeSetting[];
  /** Executions that may use the login at the same time; unlimited when omitted. */
  loginConcurrency?: number;
  login: RuntimeLoginMethod;
  /** Who pays and what is needed, e.g. "ChatGPT subscription". */
  subscription: string;
}

const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** The registered runtimes, in registration order: the first one is the default. */
export class RuntimeCatalog<T extends RuntimeDescriptor = RuntimeDescriptor> {
  private readonly byId = new Map<string, T>();
  constructor(descriptors: readonly T[]) {
    if (!descriptors.length) throw new Error("At least one agent runtime is required");
    for (const descriptor of descriptors) {
      if (!ID.test(descriptor.id) || this.byId.has(descriptor.id))
        throw new Error(`Invalid or duplicate agent runtime id: ${descriptor.id}`);
      this.byId.set(descriptor.id, descriptor);
    }
  }
  all(): T[] {
    return [...this.byId.values()];
  }
  find(id: unknown): T | undefined {
    return typeof id === "string" ? this.byId.get(id) : undefined;
  }
  get defaultId(): string {
    return this.all()[0].id;
  }
}

export interface RuntimeSettingProblem {
  key: string;
  reason: "unsupported" | "invalid";
}

/** The first setting the runtime does not accept, or null. */
export function runtimeSettingProblem(
  descriptor: Pick<RuntimeDescriptor, "settings">,
  settings: Readonly<Record<string, unknown>>,
): RuntimeSettingProblem | null {
  for (const [key, value] of Object.entries(settings)) {
    if (value === undefined) continue;
    const setting = descriptor.settings.find((entry) => entry.key === key);
    if (!setting) return { key, reason: "unsupported" };
    if (
      typeof value !== "string" ||
      (setting.options && !setting.options.includes(value)) ||
      (setting.pattern && !new RegExp(setting.pattern).test(value))
    )
      return { key, reason: "invalid" };
  }
  return null;
}

/** The credential policy name that lets an execution use a runtime's login. */
export function loginCredential(runtime: string): string {
  return `${runtime}.login`;
}
