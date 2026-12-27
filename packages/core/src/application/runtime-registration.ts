/** What a runtime package registers: its descriptor plus the adapters behind it. */
import type { RuntimeDescriptor } from "../domain/index.js";
import type { AgentRunRequest, AgentRuntime } from "./execution-ports.js";
import type { RuntimeCommand, RuntimeSession } from "./runtime-setup.js";

export interface RuntimeLoginStatus {
  connected: boolean;
  /** The stored login no longer works: the owner has to connect again. */
  loginRequired?: boolean;
  /** Where the credential comes from, in plain words. */
  detail?: string;
  /** How to fix a login that cannot be used. */
  remedy?: string;
}

/** The runtime's single agent login, held by the controller (ADR 0009). */
export interface RuntimeLogin {
  /** Cheap answer for the readiness check: can an execution authenticate? */
  ready(): Promise<boolean>;
  status(): Promise<RuntimeLoginStatus>;
  /** Token logins. `save` throws with a message for the owner when the value is refused. */
  save?(value: string): Promise<void>;
  clear?(): Promise<void>;
  /** Device-code logins: the CLI process that prints the code. */
  deviceCommand?(): { bin: string; args: string[]; env: NodeJS.ProcessEnv };
}

export interface RuntimeModel {
  id: string;
  efforts?: string[];
  isDefault?: boolean;
}

/** What the controller offers to a running runtime. */
export interface RuntimeHost {
  execute: RuntimeCommand;
  /**
   * Checks that policy lets this execution use the login, loads it, then adds the Git identity and the
   * execution-scoped tools.
   */
  session<T extends object>(
    request: AgentRunRequest,
    load: () => Promise<T>,
  ): Promise<T & RuntimeSession>;
}

export interface RuntimeInstance {
  login: RuntimeLogin;
  /** Models to choose from; the descriptor's suggestions are used when omitted. */
  models?(): Promise<RuntimeModel[]>;
  runtime(host: RuntimeHost): AgentRuntime;
}

export interface RuntimeRegistration extends RuntimeDescriptor {
  create(context: { dataDir: string }): RuntimeInstance;
}
