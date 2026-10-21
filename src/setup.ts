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
<section><h2>Codex ChatGPT</h2><p id="codex">—</p><button id="login-codex">Connetti Codex</button><p><a id="codex-link" href="https://auth.openai.com/codex/device" target="_blank" rel="noopener noreferrer" hidden>Apri pagina Codex</a></p></section>
<section>
<h2>GitHub</h2><p id="github">—</p><p id="github-app">GitHub App: —</p>
<button id="login-github">Connetti con gh CLI</button>
<p><a id="github-link" href="https://github.com/login/device" target="_blank" rel="noopener noreferrer" hidden>Apri pagina GitHub</a></p>
<h3>GitHub App</h3>
<p>App globale per clone, push e PR. Manifest crea app privata con permessi <code>Contents</code> e <code>Pull requests</code>. Nessun webhook richiesto.</p>
<label>Nome app <input id="github-app-name" value="Overlord"></label>
<label>Organizzazione GitHub (facoltativa) <input id="github-app-owner" placeholder="org"></label>
<button id="create-github-app">Crea GitHub App</button>
<p>Fallback: collega app esistente con App ID e chiave privata PEM.</p>
<form id="github-app-form">
<label>App ID <input id="github-app-id" inputmode="numeric" required></label>
<label>Chiave privata PEM <input id="github-app-key" type="file" accept=".pem" required></label>
<button type="submit">Connetti GitHub App</button>
</form>
<button id="install-github-app">Installa app sui repository</button>
<button id="check-github-app">Verifica accesso repository</button>
<p id="github-app-message"></p>
<pre id="github-app-projects"></pre>
</section>
<section>
<h2>Linear</h2><p id="linear">—</p>
<p>1. Usa endpoint HTTPS pubblico raggiungibile da Linear. Manifest crea app Agent con callback e webhook corretti.</p>
<label>URL pubblico <input id="linear-public-url" type="url" placeholder="https://overlord.example.com"></label>
<button id="create-linear-app">Crea app Linear</button>
<p>2. Copia credenziali dalla pagina dell'app. Overlord le conserva nella directory dati globale.</p>
<form id="linear-config-form">
<label>Client ID <input id="linear-client-id" required autocomplete="off"></label>
<label>Client secret <input id="linear-client-secret" type="password" required autocomplete="off"></label>
<label>Webhook signing secret <input id="linear-webhook-secret" type="password" required autocomplete="off"></label>
<button type="submit">Salva app Linear</button>
</form>
<button id="login-linear">Connetti workspace Linear</button>
<p id="linear-message"></p><p><a id="linear-link" target="_blank" rel="noopener noreferrer" hidden>Apri autorizzazione Linear</a></p>
</section>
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
let linearConfigLoaded = false;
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
    const [status, linear, job, config, githubApp] = await Promise.all([
      api('/setup/status'),
      api('/linear/status').catch(() => null),
      api('/setup/job'),
      api('/linear/config').catch(() => ({configured: false, publicUrl: '', clientId: ''})),
      api('/github/app/status').catch(() => null)
    ]);
    if (!linearConfigLoaded) {
      document.getElementById('linear-public-url').value = config.publicUrl;
      document.getElementById('linear-client-id').value = config.clientId;
      linearConfigLoaded = true;
    }
    document.getElementById('codex').textContent = status.codex ? 'Connesso' : 'Da connettere';
    document.getElementById('github').textContent = status.github ? 'Connesso' : 'Da connettere';
    document.getElementById('github-app').textContent = githubApp?.configured
      ? 'GitHub App connessa: ' + (githubApp.slug || githubApp.appId)
      : 'GitHub App: da connettere';
    document.getElementById('linear').textContent = linear
      ? linear.organizations.length ? 'Connesso: ' + linear.organizations.join(', ') : 'Da installare'
      : config.configured ? 'Da installare' : 'Configura app Agent';
    output.textContent = job ? job.output + ' (' + job.state + ')' : 'Nessun login in corso';
    sessionStorage.setItem('overlord-token', token.value);
    await refreshProjects();
  } catch (error) { output.textContent = String(error); }
}
document.getElementById('connect').onclick = refresh;
document.getElementById('create-github-app').onclick = async () => {
  const popup = window.open('about:blank', 'overlord-github-manifest');
  const message = document.getElementById('github-app-message');
  if (!popup) { message.textContent = 'Consenti popup per creare GitHub App.'; return; }
  try {
    const {action, manifest} = await api('/github/app/manifest', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({
      origin: window.location.origin,
      name: document.getElementById('github-app-name').value.trim(),
      owner: document.getElementById('github-app-owner').value.trim()
    })});
    const form = document.createElement('form');
    form.method = 'POST';
    form.action = action;
    form.target = popup.name;
    const field = document.createElement('input');
    field.type = 'hidden';
    field.name = 'manifest';
    field.value = JSON.stringify(manifest);
    form.append(field);
    document.body.append(form);
    form.submit();
    message.textContent = 'Conferma creazione app su GitHub. Overlord acquisirà credenziali al callback.';
  } catch (error) { popup.close(); message.textContent = String(error); }
};
document.getElementById('github-app-form').onsubmit = async event => {
  event.preventDefault();
  const message = document.getElementById('github-app-message');
  const file = document.getElementById('github-app-key').files[0];
  if (!file) { message.textContent = 'Seleziona chiave PEM'; return; }
  try {
    const result = await api('/github/app/config', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({
      appId: document.getElementById('github-app-id').value.trim(),
      privateKey: await file.text()
    })});
    document.getElementById('github-app-key').value = '';
    message.textContent = 'App ' + result.slug + ' connessa. Installa app sui repository.';
    await refresh();
  } catch (error) { message.textContent = String(error); }
};
document.getElementById('install-github-app').onclick = async () => {
  const popup = window.open('about:blank', '_blank');
  const message = document.getElementById('github-app-message');
  try {
    const {url} = await api('/github/app/install-url');
    if (popup) popup.location.href = url;
    else message.textContent = 'Popup bloccato. Consenti popup per installare app.';
  } catch (error) { popup?.close(); message.textContent = String(error); }
};
document.getElementById('check-github-app').onclick = async () => {
  const result = document.getElementById('github-app-projects');
  try {
    const projects = await api('/github/app/projects');
    result.textContent = projects.length
      ? projects.map(project => project.id + ': ' + (project.installed ? 'accesso verificato' : project.error)).join('\\n')
      : 'Nessun progetto registrato';
  } catch (error) { result.textContent = String(error); }
};
document.getElementById('create-linear-app').onclick = async () => {
  const popup = window.open('about:blank', '_blank');
  const message = document.getElementById('linear-message');
  try {
    const publicUrl = document.getElementById('linear-public-url').value.trim();
    const {url} = await api('/linear/manifest-url?publicUrl=' + encodeURIComponent(publicUrl));
    if (popup) popup.location.href = url;
    else {
      const link = document.getElementById('linear-link');
      link.href = url;
      link.hidden = false;
    }
    message.textContent = 'Crea app in Linear, poi copia Client ID, Client secret e Webhook signing secret.';
  } catch (error) { popup?.close(); message.textContent = String(error); }
};
document.getElementById('linear-config-form').onsubmit = async event => {
  event.preventDefault();
  const message = document.getElementById('linear-message');
  try {
    await api('/linear/config', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({
      publicUrl: document.getElementById('linear-public-url').value.trim(),
      clientId: document.getElementById('linear-client-id').value.trim(),
      clientSecret: document.getElementById('linear-client-secret').value,
      webhookSecret: document.getElementById('linear-webhook-secret').value
    })});
    document.getElementById('linear-client-secret').value = '';
    document.getElementById('linear-webhook-secret').value = '';
    message.textContent = 'App salvata. Connetti workspace Linear.';
    catalogAttempted = false;
    await refresh();
  } catch (error) { message.textContent = String(error); }
};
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
    const link = document.getElementById(provider + '-link');
    const popup = window.open(link.href, '_blank', 'noopener,noreferrer');
    link.hidden = false;
    try {
      await api('/setup/login/' + provider, {method: 'POST'});
      output.textContent = 'Completa autorizzazione nella nuova scheda. Codice di verifica in arrivo…';
      await refresh();
    } catch (error) {
      popup?.close();
      output.textContent = String(error);
    }
  };
}
document.getElementById('login-linear').onclick = async () => {
  const popup = window.open('about:blank', '_blank');
  try {
    const {url} = await api('/linear/install-url');
    const link = document.getElementById('linear-link');
    link.href = url;
    link.hidden = false;
    if (popup) popup.location.href = url;
    else output.textContent = 'Popup bloccato. Usa link autorizzazione Linear.';
  } catch (error) {
    popup?.close();
    output.textContent = String(error);
  }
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
