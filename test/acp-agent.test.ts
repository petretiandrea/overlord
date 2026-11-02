import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import type { EnvironmentSession } from "@overlord/core";
import { AcpAgent } from "@overlord/acp";

const server = [
  "let pending = '';",
  "let promptId;",
  "process.stdin.on('data', chunk => {",
  "  pending += chunk.toString();",
  "  let end;",
  "  while ((end = pending.indexOf('\\n')) >= 0) {",
  "    const line = pending.slice(0, end); pending = pending.slice(end + 1);",
  "    const frame = JSON.parse(line);",
  "    const send = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');",
  "    if (frame.method === 'initialize') send({id:frame.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}});",
  "    if (frame.method === 'session/new') send({id:frame.id,result:{sessionId:'native-1'}});",
  "    if (frame.method === 'session/load') send({id:frame.id,result:{}});",
  "    if (frame.method === 'session/prompt') {",
  "      promptId = frame.id;",
  "      send({id:77,method:'session/request_permission',params:{sessionId:'native-1',options:[]}});",
  "    }",
  "    if (frame.id === 77 && !frame.method) {",
  "      if (frame.result?.outcome?.outcome !== 'cancelled') process.exit(5);",
  "      send({method:'session/update',params:{sessionId:'native-1',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Done'}}}});",
  "      send({id:promptId,result:{stopReason:'end_turn'}});",
  "    }",
  "  }",
  "});",
].join("\n");

function session(script = server): EnvironmentSession {
  return {
    resource: { provider: "devcontainer", id: "fake" },
    sandbox: "container",
    cwd: "/workspace",
    run: async () => ({ exitCode: 0, output: "" }),
    open: (_args, _signal) =>
      spawn(process.execPath, ["-e", script], {
        stdio: ["pipe", "pipe", "pipe"],
      }),
  };
}

test("ACP agent starts and resumes native session", async () => {
  const agent = new AcpAgent();
  const events: unknown[] = [];
  const config = { type: "acp" as const, command: "fake-acp", args: [] };
  const first = await agent.run(
    session(),
    config,
    "First",
    (event) => events.push(event),
    new AbortController().signal,
  );
  assert.deepEqual(first, { summary: "Done", threadId: "native-1" });
  assert.ok(events.some((event) => (event as { type?: string }).type === "thread.started"));
  const second = await agent.run(
    session(),
    config,
    "Follow-up",
    () => {},
    new AbortController().signal,
    first.threadId,
  );
  assert.deepEqual(second, { summary: "Done", threadId: "native-1" });
});

test("ACP selects advertised model before prompt and follow-up", async () => {
  const modelServer = server
    .replaceAll(
      "{sessionId:'native-1'}",
      "{sessionId:'native-1',configOptions:[{id:'model',name:'Model',type:'select',options:[{value:'gpt-6.1-sol'}]}]}",
    )
    .replace(
      "if (frame.method === 'session/load') send({id:frame.id,result:{}});",
      "if (frame.method === 'session/load') send({id:frame.id,result:{configOptions:[{id:'model',name:'Model',type:'select',options:[{value:'gpt-6.1-sol'}]}]}});",
    )
    .replace(
      "    if (frame.method === 'session/prompt') {",
      "    if (frame.method === 'session/set_config_option') { if (frame.params.configId !== 'model' || frame.params.value !== 'gpt-6.1-sol') process.exit(6); send({id:frame.id,result:{configOptions:[]}}); }\n    if (frame.method === 'session/prompt') {",
    );
  const agent = new AcpAgent();
  const config = { type: "acp" as const, command: "fake-acp", args: [], model: "gpt-6.1-sol" };
  const first = await agent.run(
    session(modelServer),
    config,
    "First",
    () => {},
    new AbortController().signal,
  );
  assert.equal(first.summary, "Done");
  const second = await agent.run(
    session(modelServer),
    config,
    "Second",
    () => {},
    new AbortController().signal,
    first.threadId,
  );
  assert.equal(second.summary, "Done");
  await assert.rejects(
    () =>
      agent.run(
        session(modelServer.replaceAll(",options:[{value:'gpt-6.1-sol'}]", "")),
        config,
        "Third",
        () => {},
        new AbortController().signal,
      ),
    /does not offer model value gpt-6.1-sol/,
  );
});

test("ACP selects advertised effort and rejects unsupported value", async () => {
  const options =
    "[{id:'model',type:'select',options:[{value:'model-1'}]},{id:'reasoning_effort',type:'select',options:[{value:'low'},{value:'high'}]}]";
  const effortServer = server
    .replace("{sessionId:'native-1'}", `{sessionId:'native-1',configOptions:${options}}`)
    .replace(
      "    if (frame.method === 'session/prompt') {",
      `    if (frame.method === 'session/set_config_option') { send({id:frame.id,result:{configOptions:${options}}}); }\n    if (frame.method === 'session/prompt') {`,
    );
  const agent = new AcpAgent();
  const events: unknown[] = [];
  const config = {
    type: "acp" as const,
    command: "fake-acp",
    args: [],
    model: "model-1",
    effort: "high",
  };
  const result = await agent.run(
    session(effortServer),
    config,
    "Work",
    (event) => events.push(event),
    new AbortController().signal,
  );
  assert.equal(result.summary, "Done");
  assert.ok(
    events.some(
      (event) =>
        (event as { type?: string; effort?: string }).type === "agent.selection" &&
        (event as { effort?: string }).effort === "high",
    ),
  );
  await assert.rejects(
    () =>
      agent.run(
        session(effortServer),
        { ...config, effort: "xhigh" },
        "Work",
        () => {},
        new AbortController().signal,
      ),
    /does not offer reasoning_effort value xhigh/,
  );
});

test("ACP rejects mismatched provider version before starting process", async () => {
  const agent = new AcpAgent();
  const config = { type: "acp" as const, command: "opencode", args: ["acp"], version: "1.19.5" };
  await assert.rejects(
    () =>
      agent.run(
        { ...session(), run: async () => ({ exitCode: 0, output: "1.19.4\n" }) },
        config,
        "work",
        () => {},
        new AbortController().signal,
      ),
    /ACP provider version mismatch: expected 1\.19\.5, got 1\.19\.4/,
  );
  const result = await agent.run(
    { ...session(), run: async () => ({ exitCode: 0, output: "1.19.5\n" }) },
    config,
    "work",
    () => {},
    new AbortController().signal,
  );
  assert.equal(result.summary, "Done");
});

test("ACP authenticates only with advertised method", async () => {
  const authServer = server
    .replace(
      "agentCapabilities:{loadSession:true}",
      "agentCapabilities:{loadSession:true},authMethods:[{id:'test-auth',name:'Test'}]",
    )
    .replace(
      "    if (frame.method === 'session/new')",
      "    if (frame.method === 'authenticate') { if (frame.params.methodId !== 'test-auth') process.exit(7); send({id:frame.id,result:{}}); }\n    if (frame.method === 'session/new')",
    );
  const events: unknown[] = [];
  const result = await new AcpAgent().run(
    session(authServer),
    { type: "acp", command: "fake-acp", args: [], authMethod: "test-auth" },
    "work",
    (event) => events.push(event),
    new AbortController().signal,
  );
  assert.equal(result.summary, "Done");
  assert.ok(events.some((event) => (event as { type?: string }).type === "acp.capabilities"));
  await assert.rejects(
    () =>
      new AcpAgent().run(
        session(authServer),
        { type: "acp", command: "fake-acp", args: [], authMethod: "unknown" },
        "work",
        () => {},
        new AbortController().signal,
      ),
    /ACP provider does not advertise auth method unknown/,
  );
});

test("ACP allows one tool call only with explicit recipe permission", async () => {
  const allowServer = server
    .replace("options:[]", "options:[{optionId:'once',kind:'allow_once'}]")
    .replace(
      "frame.result?.outcome?.outcome !== 'cancelled'",
      "frame.result?.outcome?.outcome !== 'selected' || frame.result?.outcome?.optionId !== 'once'",
    );
  const events: unknown[] = [];
  const previous = process.env.OVERLORD_ALLOW_ACP_PERMISSIONS;
  process.env.OVERLORD_ALLOW_ACP_PERMISSIONS = "1";
  let result;
  try {
    result = await new AcpAgent().run(
      session(allowServer),
      { type: "acp", command: "fake-acp", args: [], permissions: "allow-once" },
      "work",
      (event) => events.push(event),
      new AbortController().signal,
    );
  } finally {
    if (previous === undefined) delete process.env.OVERLORD_ALLOW_ACP_PERMISSIONS;
    else process.env.OVERLORD_ALLOW_ACP_PERMISSIONS = previous;
  }
  assert.equal(result.summary, "Done");
  assert.ok(
    events.some(
      (event) =>
        (event as { type?: string; decision?: string }).type === "agent.permission" &&
        (event as { decision?: string }).decision === "allowed-once",
    ),
  );
});

test("ACP recipe cannot grant tool permission without operator opt-in", async () => {
  const previous = process.env.OVERLORD_ALLOW_ACP_PERMISSIONS;
  delete process.env.OVERLORD_ALLOW_ACP_PERMISSIONS;
  try {
    await assert.rejects(
      () =>
        new AcpAgent().run(
          session(),
          { type: "acp", command: "fake-acp", args: [], permissions: "allow-once" },
          "work",
          () => {},
          new AbortController().signal,
        ),
      /ACP permissions require OVERLORD_ALLOW_ACP_PERMISSIONS=1/,
    );
  } finally {
    if (previous !== undefined) process.env.OVERLORD_ALLOW_ACP_PERMISSIONS = previous;
  }
});

test("ACP cancellation sends session/cancel and ends prompt", async () => {
  const cancelServer = [
    "let pending = ''; let promptId;",
    "process.stdin.on('data', chunk => { pending += chunk.toString(); let end;",
    "while ((end = pending.indexOf('\\n')) >= 0) {",
    "const frame = JSON.parse(pending.slice(0,end)); pending = pending.slice(end+1);",
    "const send = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');",
    "if (frame.method === 'initialize') send({id:frame.id,result:{protocolVersion:1}});",
    "if (frame.method === 'session/new') send({id:frame.id,result:{sessionId:'cancel-session'}});",
    "if (frame.method === 'session/prompt') { promptId = frame.id; send({method:'session/update',params:{sessionId:'cancel-session',update:{sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'working'}}}}); }",
    "if (frame.method === 'session/cancel') send({id:promptId,result:{stopReason:'cancelled'}});",
    "}});",
  ].join("\n");
  const controller = new AbortController();
  let ready: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const turn = new AcpAgent().run(
    session(cancelServer),
    { type: "acp", command: "fake-acp", args: [] },
    "work",
    (event) => {
      if ((event as { type?: string }).type === "acp.session_update") ready();
    },
    controller.signal,
  );
  await started;
  controller.abort();
  await assert.rejects(turn, /ACP turn cancelled/);
});

test("ACP agent refuses non-isolated runtime", async () => {
  await assert.rejects(
    () =>
      new AcpAgent().run(
        { ...session(), sandbox: "read-only" },
        { type: "acp", command: "fake-acp", args: [] },
        "Work",
        () => {},
        new AbortController().signal,
      ),
    /interactive isolated runtime/,
  );
});
