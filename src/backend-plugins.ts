/**
 * The execution backends of this installation (ADR 0033). A new backend is its package plus one entry
 * here: composition, the on/off setting and the console derive from it.
 */
import type { BackendPlugin } from "@overlord/core/application";
import { dockerBackend } from "@overlord/docker";
import { kubernetesBackend } from "@overlord/kubernetes";

export const builtinBackends: readonly BackendPlugin[] = [dockerBackend, kubernetesBackend];

/** Remote machines are instances of one kind, listed in the `sshBackends` settings. */
export { sshBackend as remoteBackend, type SshMachine as RemoteMachine } from "@overlord/ssh";
