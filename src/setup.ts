import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import express from "express";
import type { HttpExtension } from "./server.js";

type Provider = "codex" | "github";
type LoginJob = { provider: Provider; state: "running" | "done" | "failed"; output: string };

function runStatus(bin: string, args: string[], env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout?.on("data", (chunk) => {
      output += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      output += String(chunk);
    });
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code === 0 ? output : null));
  });
}

const page = `<!doctype html>
<html lang="it">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Overlord setup</title>
<style>
body{font:16px system-ui,sans-serif;max-width:760px;margin:3rem auto;padding:0 1rem;line-height:1.5}
input,button,select{font:inherit;padding:.55rem}input,select{width:min(100%,34rem);box-sizing:border-box}
input[type=checkbox]{width:auto}label{display:block;margin:.6rem 0}
section{border:1px solid #aaa;border-radius:8px;padding:1rem;margin:1rem 0}
button{margin:.3rem .3rem .3rem 0;cursor:pointer}pre{white-space:pre-wrap;overflow-wrap:anywhere}
</style>
<h1>Overlord setup</h1>
<p>Inserisci token amministrativo Overlord. Resta solo in questa scheda.</p>
<input id="token" type="password" autocomplete="off" aria-label="Token amministrativo">
<button id="connect">Connetti</button>
<section><h2>Codex ChatGPT</h2><p id="codex">—</p><button id="login-codex">Accedi</button></section>
<section><h2>GitHub</h2><p id="github">—</p><button id="login-github">Accedi</button></section>
<section><h2>Linear</h2><p id="linear">—</p><button id="login-linear">Installa app</button><p>Richiede app OAuth Agent e callback HTTPS pubblico.</p></section>
<section>
<h2>Progetti</h2>
<div id="projects">Connetti per caricare progetti.</div>
<h3>Crea o modifica progetto</h3>
<form id="project-form">
<label>ID Overlord <input id="project-id" required pattern="[A-Za-z0-9][A-Za-z0-9_-]*"></label>
<label>Repository Git <input id="repository" required placeholder="https://github.com/org/repo.git"></label>
<label>Branch base <input id="base-branch" required value="main"></label>
<label>Recipe nel repository <input id="recipe-path" required value="overlord.yaml"></label>
<label>Run simultanei <input id="concurrency" type="number" min="1" required value="1"></label>
<label><input id="publish-pr" type="checkbox" checked> Pubblica PR draft</label>
<label>Sorgente Linear <select id="linear-kind"><option value="">Nessuna</option><option value="team">Team</option><option value="project">Progetto Linear</option></select></label>
<label>Team o progetto Linear <select id="linear-target"></select></label>
<button type="submit">Salva progetto</button>
</form>
<p id="project-message"></p>
</section>
<section><h2>Login in corso</h2><pre id="output">—</pre><button id="cancel">Annulla</button></section>
<script>
const token = document.getElementById('token');
token.value = sessionStorage.getItem('overlord-token') || '';
const output = document.getElementById('output');
async function api(path, options = {}) {
  const response = await fetch(path, {...options, headers: {'Authorization': 'Bearer ' + token.value, ...options.headers}});
  const data = await response.json();
  if (!response.ok) throw Error(data.error || 'HTTP ' + response.status);
  return data;
}
let linearCatalog = null;
let catalogAttempted = false;
function fillTargets(selected = '') {
  const kind = document.getElementById('linear-kind').value;
  const target = document.getElementById('linear-target');
  target.replaceChildren();
  const items = kind === 'team' ? linearCatalog?.teams || [] : kind === 'project' ? linearCatalog?.projects || [] : [];
  for (const item of items) {
    const option = document.createElement('option');
    option.value = item.id;
    option.textContent = item.key ? item.key + ' — ' + item.name : item.name;
    target.append(option);
  }
  target.value = selected || items[0]?.id || '';
  target.disabled = !kind || items.length === 0;
}
document.getElementById('linear-kind').onchange = () => fillTargets();
function renderProjects(projects, mappings) {
  const list = document.getElementById('projects');
  list.replaceChildren();
  if (!projects.length) { list.textContent = 'Nessun progetto. Creane uno qui sotto.'; return; }
  for (const project of projects) {
    const mapping = mappings.find(item => item.projectId === project.id);
    const target = mapping?.teamId
      ? linearCatalog?.teams.find(item => item.id === mapping.teamId)
      : linearCatalog?.projects.find(item => item.id === mapping?.linearProjectId);
    const row = document.createElement('p');
    row.textContent = project.id + ' → ' + project.repository + ' → Linear: ' +
      (mapping ? (target?.name || mapping.teamId || mapping.linearProjectId) : 'nessuna');
    const edit = document.createElement('button');
    edit.textContent = 'Modifica';
    edit.onclick = () => {
      document.getElementById('project-id').value = project.id;
      document.getElementById('repository').value = project.repository;
      document.getElementById('base-branch').value = project.baseBranch;
      document.getElementById('recipe-path').value = project.recipePath;
      document.getElementById('concurrency').value = String(project.maxConcurrentRuns);
      document.getElementById('publish-pr').checked = project.publishPullRequest;
      document.getElementById('linear-kind').value = mapping?.teamId ? 'team' : mapping?.linearProjectId ? 'project' : '';
      fillTargets(mapping?.teamId || mapping?.linearProjectId || '');
    };
    row.append(' ', edit);
    list.append(row);
  }
}
async function refreshProjects() {
  const [projects, mappings] = await Promise.all([
    api('/projects'),
    api('/linear/mappings').catch(() => [])
  ]);
  if (!catalogAttempted) {
    linearCatalog = await api('/linear/catalog').catch(() => null);
    catalogAttempted = true;
    fillTargets();
  }
  renderProjects(projects, mappings);
}
async function refresh() {
  try {
    const [status, linear, job] = await Promise.all([
      api('/setup/status'),
      api('/linear/status').catch(() => null),
      api('/setup/job')
    ]);
    document.getElementById('codex').textContent = status.codex ? 'Connesso' : 'Da connettere';
    document.getElementById('github').textContent = status.github ? 'Connesso' : 'Da connettere';
    document.getElementById('linear').textContent = linear
      ? linear.organizations.length ? 'Connesso: ' + linear.organizations.join(', ') : 'Da installare'
      : 'Configura app OAuth e LINEAR_WEBHOOK_SECRET';
    output.textContent = job ? job.output + ' (' + job.state + ')' : 'Nessun login in corso';
    sessionStorage.setItem('overlord-token', token.value);
    await refreshProjects();
  } catch (error) { output.textContent = String(error); }
}
document.getElementById('connect').onclick = refresh;
document.getElementById('project-form').onsubmit = async event => {
  event.preventDefault();
  const message = document.getElementById('project-message');
  const id = document.getElementById('project-id').value.trim();
  const kind = document.getElementById('linear-kind').value;
  const target = document.getElementById('linear-target').value;
  try {
    if (kind && !target) throw Error('Seleziona team o progetto Linear');
    await api('/projects', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({
      id, repository: document.getElementById('repository').value.trim(),
      baseBranch: document.getElementById('base-branch').value.trim(),
      recipePath: document.getElementById('recipe-path').value.trim(),
      maxConcurrentRuns: Number(document.getElementById('concurrency').value),
      publishPullRequest: document.getElementById('publish-pr').checked
    })});
    if (kind) await api('/linear/mappings/' + encodeURIComponent(id), {
      method: 'PUT', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(kind === 'team' ? {teamId: target} : {linearProjectId: target})
    });
    else if (linearCatalog) await api('/linear/mappings/' + encodeURIComponent(id), {method: 'DELETE'});
    message.textContent = 'Progetto salvato';
    await refreshProjects();
  } catch (error) { message.textContent = String(error); }
};
for (const provider of ['codex', 'github']) {
  document.getElementById('login-' + provider).onclick = async () => {
    try { await api('/setup/login/' + provider, {method: 'POST'}); await refresh(); }
    catch (error) { output.textContent = String(error); }
  };
}
document.getElementById('login-linear').onclick = async () => {
  try { const {url} = await api('/linear/install-url'); window.location.href = url; }
  catch (error) { output.textContent = String(error); }
};
document.getElementById('cancel').onclick = async () => {
  try { await api('/setup/job', {method: 'DELETE'}); await refresh(); }
  catch (error) { output.textContent = String(error); }
};
setInterval(() => { if (token.value) void refresh(); }, 2000);
if (token.value) void refresh();
</script>
</html>`;

/** Local setup UI delegates credential flows to installed CLIs. */
export function createSetupIntegration(dataDir: string): HttpExtension {
  const publicRouter = express.Router();
  const protectedRouter = express.Router();
  let job: LoginJob | null = null;
  let child: ChildProcess | null = null;

  const codexEnv = { ...process.env, CODEX_HOME: join(dataDir, "codex-home") };
  const githubEnv = { ...process.env, GH_CONFIG_DIR: join(dataDir, "github") };

  publicRouter.get("/setup", (_request, response) => {
    response.type("html").send(page);
  });

  protectedRouter.get("/setup/status", async (_request, response) => {
    const [codex, github] = await Promise.all([
      runStatus("codex", ["login", "status"], codexEnv),
      runStatus("gh", ["auth", "status"], githubEnv),
    ]);
    response.json({ codex: /Logged in using ChatGPT/i.test(codex ?? ""), github: github !== null });
  });

  protectedRouter.get("/setup/job", (_request, response) => response.json(job));

  protectedRouter.post("/setup/login/:provider", (request, response) => {
    const provider = request.params.provider;
    if (provider !== "codex" && provider !== "github") {
      response.status(404).json({ error: "Unknown provider" });
      return;
    }
    if (job?.state === "running") {
      response.status(409).json({ error: "Login already running" });
      return;
    }

    const bin = provider === "codex" ? "codex" : "gh";
    const args =
      provider === "codex"
        ? ["login", "--device-auth"]
        : ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web"];
    const env = provider === "codex" ? codexEnv : githubEnv;
    const current: LoginJob = { provider, state: "running", output: "Avvio login…" };
    job = current;
    child = spawn(bin, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    const append = (chunk: Buffer) => {
      current.output = (current.output + String(chunk)).slice(-8000);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", (error) => {
      current.output += `\n${error.message}`;
      current.state = "failed";
      child = null;
    });
    child.on("close", async (code) => {
      if (current.state !== "running") return;
      child = null;
      const helper =
        code === 0 && provider === "github"
          ? await runStatus("gh", ["auth", "setup-git"], githubEnv)
          : "ok";
      current.state = code === 0 && helper !== null ? "done" : "failed";
    });
    response.status(202).json({ started: provider });
  });

  protectedRouter.delete("/setup/job", (_request, response) => {
    if (child) child.kill();
    if (job?.state === "running") job.state = "failed";
    response.json({ cancelled: true });
  });

  return {
    publicRouter,
    protectedRouter,
    close: async () => {
      child?.kill();
    },
  };
}
