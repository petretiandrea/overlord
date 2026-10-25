import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import express from "express";
import type { HttpExtension } from "./server.js";

type LoginJob = {
  provider: "codex";
  state: "running" | "done" | "failed";
  output: string;
  deviceCode?: string;
};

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
body{font:16px system-ui,sans-serif;max-width:850px;margin:0 auto;padding:2rem 1rem 5rem;line-height:1.5;color:#17212b;background:#f7f9fb}
header{margin-bottom:1.5rem}header p,.hint{color:#526274}
nav{display:flex;flex-wrap:wrap;gap:.8rem;margin:1rem 0}nav a{color:#1557a0}
section{background:white;border:1px solid #dce3ea;border-radius:12px;padding:1.4rem;margin:1rem 0;box-shadow:0 2px 8px #17212b0a}
h2{margin:.1rem 0 .5rem;font-size:1.3rem}h3{margin:1.4rem 0 .5rem;font-size:1.05rem}
input,button,select,textarea{font:inherit;padding:.6rem .7rem}input,select,textarea{width:min(100%,36rem);box-sizing:border-box;border:1px solid #aebbc8;border-radius:6px}
input[type=checkbox]{width:auto}label{display:block;margin:.7rem 0}
button{margin:.35rem .35rem .35rem 0;cursor:pointer;border:1px solid #aebbc8;border-radius:6px;background:white}
button.primary{background:#1557a0;color:white;border-color:#1557a0}button:focus-visible,a:focus-visible{outline:3px solid #ffb11a;outline-offset:2px}
.status{font-weight:600}.notice{background:#eef5ff;border:1px solid #b4d1f1;border-radius:8px;padding:1rem;margin-top:1rem}
.code-row{display:flex;align-items:center;flex-wrap:wrap;gap:.8rem}.device-code{font:700 1.8rem ui-monospace,monospace;letter-spacing:.08em;background:white;padding:.4rem .8rem;border-radius:6px}
pre{white-space:pre-wrap;overflow-wrap:anywhere}details{margin:1rem 0}details summary{cursor:pointer;font-weight:600}
[hidden]{display:none!important}
</style>
<header><h1>Configura Overlord</h1><p>Completa accesso, Codex, GitHub, Linear e progetto. Dati restano nella directory Overlord.</p>
<nav aria-label="Passi configurazione"><a href="#access">1 Accesso</a><a href="#codex-section">2 Codex</a><a href="#github-section">3 GitHub</a><a href="#linear-section">4 Linear</a><a href="#projects-section">5 Progetti</a><a href="/dashboard">Attività ↗</a></nav></header>
<section id="access"><h2>1 · Accesso amministratore</h2><p class="hint">Inserisci token stampato all'avvio. Resta solo in questa scheda.</p>
<input id="token" type="password" autocomplete="off" aria-label="Token amministrativo">
<button id="connect" class="primary">Carica stato</button><button id="cancel" hidden>Interrompi login</button><p id="output" role="status"></p></section>
<section id="codex-section"><h2>2 · Codex ChatGPT</h2><p class="status" id="codex">—</p>
<p class="hint">Usa abbonamento ChatGPT. Codice generato da Codex CLI compare qui.</p>
<button id="login-codex" class="primary">Genera codice Codex</button>
<div id="codex-login" class="notice" hidden><p>1. Copia codice. 2. Apri pagina Codex. 3. Inserisci codice e completa accesso.</p>
<div id="codex-code-row" class="code-row" hidden><code id="codex-code" class="device-code"></code><button id="copy-codex">Copia codice</button></div>
<p><a id="codex-link" href="https://auth.openai.com/codex/device" target="_blank" rel="noopener noreferrer">Apri pagina Codex ↗</a></p>
<p id="codex-job-status" role="status">Generazione codice…</p><details id="codex-details"><summary>Output Codex CLI</summary><pre id="codex-output"></pre></details></div></section>
<section id="github-section"><h2>3 · GitHub</h2><p class="status" id="github-app">GitHub App: —</p><p class="hint">GitHub App autorizza clone, push e PR sui repository installati.</p>
<label>Nome app <input id="github-app-name" value="Overlord"></label>
<label>Organizzazione GitHub (facoltativa) <input id="github-app-owner" placeholder="org"></label>
<button id="create-github-app" class="primary">Crea GitHub App</button>
<button id="install-github-app">Installa sui repository</button>
<button id="check-github-app">Verifica accesso ai progetti Overlord</button>
<p class="hint">Controllo verifica progetti registrati. Con GitHub App installata, <code>repo: owner/name</code> in issue Linear può importare automaticamente repository accessibile.</p>
<p id="github-app-message" role="status"></p><pre id="github-app-projects"></pre>
<details><summary>Collega app esistente con chiave PEM</summary>
<form id="github-app-form">
<label>App ID <input id="github-app-id" inputmode="numeric" required></label>
<label>Chiave privata PEM <input id="github-app-key" type="file" accept=".pem" required></label>
<button type="submit">Connetti GitHub App</button>
</form></details>
</section>
<section id="linear-section"><h2>4 · Linear</h2><p class="status" id="linear">—</p>
<p class="hint">Serve URL HTTPS pubblico per callback e webhook. Crea app Agent, salva credenziali, poi connetti workspace.</p>
<h3>4.1 · Crea app Agent</h3>
<label>URL pubblico <input id="linear-public-url" type="url" placeholder="https://overlord.example.com"></label>
<button id="create-linear-app">Crea app Linear</button>
<h3>4.2 · Salva credenziali app</h3>
<form id="linear-config-form">
<label>Client ID <input id="linear-client-id" required autocomplete="off"></label>
<label>Client secret <input id="linear-client-secret" type="password" required autocomplete="off"></label>
<label>Webhook signing secret <input id="linear-webhook-secret" type="password" required autocomplete="off"></label>
<button type="submit">Salva app Linear</button>
</form>
<h3>4.3 · Autorizza workspace</h3><button id="login-linear" class="primary">Connetti workspace Linear</button>
<h3>4.4 · Selezione agente</h3><p class="hint">Catalogo Codex caricato automaticamente. Puoi scegliere modelli manualmente, uno per riga. Overlord crea label Linear per provider, model ed effort.</p>
<textarea id="linear-models" rows="4" placeholder="gpt-6.1-sol" aria-label="Modelli Codex"></textarea>
<button id="save-linear-models">Salva modelli e sincronizza label</button>
<button id="discover-linear-models">Usa catalogo Codex e sincronizza</button>
<p id="linear-model-mode" class="hint"></p>
<p id="linear-message"></p><p><a id="linear-link" target="_blank" rel="noopener noreferrer" hidden>Apri autorizzazione Linear</a></p>
</section>
<section id="projects-section"><h2>5 · Progetti</h2><p class="hint">Ogni progetto collega repository, recipe Dev Container e opzionale sorgente Linear.</p>
<div id="projects">Connetti per caricare progetti.</div>
<h3>Crea o modifica progetto</h3>
<form id="project-form">
<label>ID Overlord <input id="project-id" required pattern="[A-Za-z0-9][A-Za-z0-9_-]*"></label>
<label>Repository Git <input id="repository" required placeholder="https://github.com/org/repo.git"></label>
<label>Branch base <input id="base-branch" required value="main"></label>
<label>Recipe nel repository <input id="recipe-path" required value="overlord.yaml"></label>
<label>Run simultanei <input id="concurrency" type="number" min="1" required value="1"></label>
<label>Sorgente Linear <select id="linear-kind"><option value="">Nessuna</option><option value="team">Team</option><option value="project">Progetto Linear</option></select></label>
<label>Team o progetto Linear <select id="linear-target"></select></label>
<p>Scrivi <code>repo: outbox-go</code> nella descrizione issue. Overlord cerca progetti registrati e repository installati sulla GitHub App; match univoco nuovo crea progetto con branch GitHub e recipe predefinita. Usa <code>repo: owner/name</code> se nome è ambiguo. Senza indicazione usa associazione progetto/team Linear o progetto unico.</p>
<button type="submit">Salva progetto</button>
</form>
<p id="project-message"></p>
</section>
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
      document.getElementById('linear-models').value = (config.models || []).join('\\n');
      document.getElementById('linear-model-mode').textContent = config.automaticModels
        ? 'Catalogo Codex automatico' : 'Catalogo modelli manuale';
      if (config.configured && !config.models?.length)
        document.getElementById('linear-message').textContent = 'Nessun modello Codex trovato. Verifica login Codex oppure inserisci modelli manualmente.';
      linearConfigLoaded = true;
    }
    document.getElementById('codex').textContent = status.codex ? 'Connesso' : 'Da connettere';
    document.getElementById('github-app').textContent = githubApp?.configured
      ? 'GitHub App connessa: ' + (githubApp.slug || githubApp.appId)
      : 'GitHub App: da connettere';
    document.getElementById('linear').textContent = linear
      ? linear.organizations.length ? 'Connesso: ' + linear.organizations.join(', ') : 'Da installare'
      : config.configured ? 'Da installare' : 'Configura app Agent';
    document.getElementById('cancel').hidden = job?.state !== 'running';
    if (job) {
      const panel = document.getElementById(job.provider + '-login');
      panel.hidden = false;
      document.getElementById(job.provider + '-job-status').textContent =
        job.state === 'running' ? 'In attesa completamento…' : job.state === 'done' ? 'Login completato' : 'Login non riuscito';
      document.getElementById(job.provider + '-output').textContent = job.output;
      if (job.provider === 'codex') {
        document.getElementById('codex-code-row').hidden = !job.deviceCode || job.state === 'done';
        document.getElementById('codex-code').textContent = job.deviceCode || '';
        document.getElementById('codex-details').open = !job.deviceCode && job.state !== 'done';
      }
    }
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
      : 'Nessun progetto Overlord registrato. Crea progetto nel passo 5, poi verifica accesso qui.';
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
      webhookSecret: document.getElementById('linear-webhook-secret').value,
      models: document.getElementById('linear-models').value.split(/\\r?\\n/).map(value => value.trim()).filter(Boolean)
    })});
    document.getElementById('linear-client-secret').value = '';
    document.getElementById('linear-webhook-secret').value = '';
    message.textContent = 'App salvata. Connetti workspace Linear.';
    catalogAttempted = false;
    await refresh();
  } catch (error) { message.textContent = String(error); }
};
document.getElementById('save-linear-models').onclick = async () => {
  const message = document.getElementById('linear-message');
  try {
    const models = document.getElementById('linear-models').value.split(/\\r?\\n/).map(value => value.trim()).filter(Boolean);
    const result = await api('/linear/models', {method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({models})});
    message.textContent = 'Modelli salvati. Label create: ' + result.created;
  } catch (error) { message.textContent = String(error); }
};
document.getElementById('discover-linear-models').onclick = async () => {
  const message = document.getElementById('linear-message');
  try {
    const result = await api('/linear/models', {method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({models: []})});
    document.getElementById('linear-models').value = result.models.join('\\n');
    document.getElementById('linear-model-mode').textContent = 'Catalogo Codex automatico';
    message.textContent = 'Modelli Codex trovati: ' + result.models.length + '. Label create: ' + result.created;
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
      maxConcurrentRuns: Number(document.getElementById('concurrency').value)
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
{
  const provider = 'codex';
  document.getElementById('login-codex').onclick = async () => {
    try {
      await api('/setup/login/' + provider, {method: 'POST'});
      document.getElementById(provider + '-login').hidden = false;
      document.getElementById(provider + '-section').scrollIntoView({behavior: 'smooth'});
      output.textContent = 'Attendi codice nella sezione Codex.';
      await refresh();
    } catch (error) {
      output.textContent = String(error);
    }
  };
}
document.getElementById('copy-codex').onclick = async () => {
  try {
    await navigator.clipboard.writeText(document.getElementById('codex-code').textContent);
    document.getElementById('codex-job-status').textContent = 'Codice copiato';
  } catch (error) { document.getElementById('codex-job-status').textContent = 'Copia manualmente: ' + String(error); }
};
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

/** Local setup UI delegates Codex login to its CLI. */
export function createSetupIntegration(dataDir: string): HttpExtension {
  mkdirSync(join(dataDir, "codex-home"), { recursive: true, mode: 0o700 });
  const publicRouter = express.Router();
  const protectedRouter = express.Router();
  let job: LoginJob | null = null;
  let child: ChildProcess | null = null;

  const codexEnv = { ...process.env, CODEX_HOME: join(dataDir, "codex-home") };

  publicRouter.get("/setup", (_request, response) => {
    response.type("html").send(page);
  });

  protectedRouter.get("/setup/status", async (_request, response) => {
    const codex = await runStatus("codex", ["login", "status"], codexEnv);
    response.json({ codex: /Logged in using ChatGPT/i.test(codex ?? "") });
  });

  protectedRouter.get("/setup/job", (_request, response) => response.json(job));

  protectedRouter.post("/setup/login/:provider", (request, response) => {
    if (request.params.provider !== "codex") {
      response.status(404).json({ error: "Unknown provider" });
      return;
    }
    if (job?.state === "running") {
      response.status(409).json({ error: "Login already running" });
      return;
    }

    const current: LoginJob = { provider: "codex", state: "running", output: "Avvio login…" };
    job = current;
    child = spawn("codex", ["login", "--device-auth"], {
      env: codexEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const append = (chunk: Buffer) => {
      current.output = (current.output + String(chunk)).slice(-8000);
      current.deviceCode = current.output.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/i)?.[0];
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", (error) => {
      current.output += `\n${error.message}`;
      current.state = "failed";
      child = null;
    });
    child.on("close", (code) => {
      if (current.state !== "running") return;
      child = null;
      current.state = code === 0 ? "done" : "failed";
    });
    response.status(202).json({ started: "codex" });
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
