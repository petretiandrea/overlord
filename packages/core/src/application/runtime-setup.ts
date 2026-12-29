import type { AgentMcpServer } from "./agent-context.js";
/** What every agent runtime does inside an environment before and after its own protocol. */
import {
  EnvironmentError,
  ExecutionFailure,
  runtimeSettingProblem,
  type RuntimeDescriptor,
} from "../domain/index.js";
import { browserMcpServer } from "./agent-context.js";
import type { AgentRunRequest, Command } from "./execution-ports.js";

/** Compute operations are injected: a runtime only speaks its CLI protocol. */
export type RuntimeCommand = (
  request: AgentRunRequest,
  command: Command,
  signal: AbortSignal,
) => Promise<{ exitCode: number; output: string }>;

export interface RuntimeTools {
  url: string;
  mcpServers?: readonly AgentMcpServer[];
  githubCredentialsUrl?: string;
  toolNames?: readonly string[];
  feedbackSignals?: boolean;
  token: string;
  release(): void;
}

/** What the controller grants to one execution, whatever the runtime. */
export interface RuntimeSession {
  gitIdentity?: { name: string; email: string } | null;
  tools?: RuntimeTools;
}

/** Git identity, trusted workspace and GitHub credential helper variables. */
export function sessionEnvironment(home: string, session: RuntimeSession): Record<string, string> {
  const environment: Record<string, string> = {
    HOME: "/tmp/overlord-home",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: "/workspace",
  };
  if (session.gitIdentity) {
    const { name, email } = session.gitIdentity;
    if (
      !/^[A-Za-z0-9-]+\[bot\]$/.test(name) ||
      !/^[1-9]\d*\+/.test(email) ||
      email !== email.split("+")[0] + "+" + name + "@users.noreply.github.com"
    )
      throw new ExecutionFailure("policy_denied", "Invalid GitHub App commit identity");
    Object.assign(environment, {
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: name,
      GIT_COMMITTER_EMAIL: email,
    });
  }
  if (session.tools) environment.OVERLORD_REPOSITORY_TOOLS_TOKEN = session.tools.token;
  if (session.tools?.githubCredentialsUrl)
    Object.assign(environment, {
      OVERLORD_GITHUB_CREDENTIALS_URL: session.tools.githubCredentialsUrl,
      OVERLORD_GITHUB_ACCESS: home + "/github-access.cjs",
      PATH: home + "/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      GIT_CONFIG_COUNT: "4",
      GIT_CONFIG_KEY_1: "credential.helper",
      GIT_CONFIG_VALUE_1: "",
      GIT_CONFIG_KEY_2: "credential.helper",
      GIT_CONFIG_VALUE_2: "!node " + home + "/github-access.cjs credential",
      GIT_CONFIG_KEY_3: "credential.useHttpPath",
      GIT_CONFIG_VALUE_3: "true",
    });
  return environment;
}

/**
 * Writes the runtime's private files; input is {home, skills, script, mcp?, links?}. Runs inside the environment.
 * The MCP config is a private file, so a bearer token never appears in argv.
 * Each link makes `path` a symlink to the directory `target` (created if missing), moving in what a
 * previous run left at `path`: a runtime keeps its session files on the workspace through it.
 */
export const prepareRuntimeScript = String.raw`
const fs=require('node:fs'),path=require('node:path');let d='';
process.stdin.on('data',x=>d+=x);
process.stdin.on('end',()=>{
  const p=JSON.parse(d);
  for(const dir of [p.home,process.env.HOME])fs.mkdirSync(dir,{recursive:true,mode:448});
  for(const l of p.links||[]){
    fs.mkdirSync(l.target,{recursive:true,mode:448});
    let s=null;try{s=fs.lstatSync(l.path)}catch{}
    if(s&&s.isSymbolicLink()&&fs.readlinkSync(l.path)===l.target)continue;
    if(s&&s.isDirectory()){fs.cpSync(l.path,l.target,{recursive:true,force:false,errorOnExist:false});fs.rmSync(l.path,{recursive:true,force:true});}
    else if(s)fs.rmSync(l.path,{force:true});
    fs.mkdirSync(path.dirname(l.path),{recursive:true,mode:448});
    fs.symlinkSync(l.target,l.path);
  }
  if(p.mcp)fs.writeFileSync(p.home+'/overlord-mcp.json',JSON.stringify({mcpServers:p.mcp}),{mode:384});
  for(const f of p.skills||[]){const t=path.join(p.home,'skills',f.path);fs.mkdirSync(path.dirname(t),{recursive:true,mode:448});fs.writeFileSync(t,f.content,{mode:384});}
  if(p.script){
    fs.mkdirSync(p.home+'/bin',{recursive:true,mode:448});
    fs.writeFileSync(p.home+'/github-access.cjs',p.script,{mode:384});
    fs.writeFileSync(p.home+'/bin/gh','#!/bin/sh\nexec node '+p.home+'/github-access.cjs "$@"\n',{mode:448});
  }
});`;

/** Fails when the image lacks the runtime's CLI, or the browser the environment asks for. */
export async function requireRuntimeTools(
  execute: RuntimeCommand,
  request: AgentRunRequest,
  environment: Record<string, string>,
  cli: { executable: string; missing: string },
  signal: AbortSignal,
): Promise<void> {
  const version = await execute(
    request,
    { executable: cli.executable, args: ["--version"], cwd: "/workspace", environment },
    signal,
  );
  if (version.exitCode !== 0) throw new ExecutionFailure("unsupported_capability", cli.missing);
  const browser = browserMcpServer(request);
  if (!browser) return;
  const present = await execute(
    request,
    {
      executable: "sh",
      args: ["-c", "command -v " + browser.command],
      cwd: "/workspace",
      environment,
    },
    signal,
  );
  if (present.exitCode !== 0)
    throw new ExecutionFailure(
      "unsupported_capability",
      "Environment requests a browser but the image has no playwright-mcp (use the browser image)",
    );
}

/** The agent's settings, checked again at run time against what the runtime declares. */
export function runtimeSettings(
  descriptor: Pick<RuntimeDescriptor, "name" | "settings">,
  request: AgentRunRequest,
): Record<string, string> {
  const settings = request.work.route.agent.settings ?? {};
  const problem = runtimeSettingProblem(descriptor, settings);
  if (problem?.reason === "unsupported")
    throw new ExecutionFailure(
      "unsupported_capability",
      `Unsupported ${descriptor.name} agent settings`,
    );
  if (problem)
    throw new ExecutionFailure(
      "policy_denied",
      `Invalid ${descriptor.name} ${problem.key} setting`,
    );
  return settings;
}

/** Turns anything a run throws into a failure that carries no secret. */
export function runtimeFailure(
  error: unknown,
  run: {
    name: string;
    stage: string;
    /** The agent itself was running: a retry could repeat its effects. */
    started: boolean;
    aborted: boolean;
    redact: (value: string) => string;
  },
): ExecutionFailure {
  if (error instanceof ExecutionFailure) return error;
  const reason = run
    .redact(error instanceof Error ? error.message : "Unknown failure")
    .slice(0, 1500);
  const denied =
    error instanceof EnvironmentError &&
    ["policy_denied", "unsupported_capability"].includes(error.code);
  return new ExecutionFailure(
    denied
      ? ((error as EnvironmentError).code as "policy_denied" | "unsupported_capability")
      : run.started
        ? "runtime"
        : "infrastructure",
    `${run.name} ${run.stage} failed: ${reason}`,
    !denied && !run.started && !run.aborted,
  );
}

export function redactor(secrets: () => readonly string[]) {
  return (value: string) =>
    secrets().reduce(
      (text, secret) => (secret ? text.split(secret).join("[REDACTED]") : text),
      value,
    );
}
