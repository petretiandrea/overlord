export const dashboardPage = `<!doctype html>
<html lang="it">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Overlord · Attività</title>
<style>
body{font:16px system-ui,sans-serif;margin:0;background:#f7f9fb;color:#17212b;line-height:1.5}
header,main{max-width:1200px;margin:auto;padding:1rem}
header{display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap}
h1{margin:.4rem 0}h2{font-size:1.2rem;margin:0 0 1rem}
a{color:#1557a0}input,button{font:inherit;padding:.55rem .7rem;border:1px solid #aebbc8;border-radius:6px}
button{cursor:pointer;background:white}button:focus-visible,a:focus-visible,input:focus-visible{outline:3px solid #ffb11a;outline-offset:2px}
form{display:flex;gap:.5rem;flex-wrap:wrap}input{min-width:16rem}form button{background:#1557a0;color:white;border-color:#1557a0}
.layout{display:grid;grid-template-columns:minmax(250px,340px) minmax(0,1fr);gap:1rem}
section{background:white;border:1px solid #dce3ea;border-radius:12px;padding:1.2rem;min-width:0}
#tasks{display:grid;gap:.5rem;max-height:75vh;overflow:auto}
.task{text-align:left;width:100%;display:grid;gap:.2rem;overflow-wrap:anywhere}.task[aria-pressed=true]{border-color:#1557a0;background:#eef5ff}
.muted{color:#526274}.error{color:#a12828}.status{font-weight:700}.prompt{white-space:pre-wrap;overflow-wrap:anywhere}
#events{list-style:none;padding:0;margin:1rem 0}#events li{border-left:3px solid #dce3ea;padding:.3rem 0 .8rem 1rem;margin:.5rem 0}
#events li.failed{border-color:#b93a3a}#events li.progress{border-color:#1557a0}
time{font-size:.85rem;color:#526274}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f7f9fb;padding:.6rem;border-radius:6px;max-height:24rem;overflow:auto}
details summary{cursor:pointer}#message{min-height:1.5rem}
@media(max-width:700px){.layout{grid-template-columns:1fr}#tasks{max-height:16rem}}
</style>
<header><div><h1>Attività Overlord</h1><a href="/setup">Configurazione</a></div>
<form id="login"><input id="token" type="password" autocomplete="off" aria-label="Token amministrativo" placeholder="Token amministrativo" required><button>Connetti</button></form></header>
<main><p id="message" role="status" class="muted">Inserisci token amministrativo per vedere attività.</p>
<div class="layout"><section><h2>Task recenti</h2><div id="tasks"></div></section>
<section><h2 id="title">Seleziona task</h2><p id="meta" class="muted"></p><p id="stage" class="status"></p>
<p id="prompt" class="prompt"></p><ol id="events"></ol></section></div></main>
<script>
const token = document.getElementById('token');
const message = document.getElementById('message');
const tasksList = document.getElementById('tasks');
const eventsList = document.getElementById('events');
const stages = {
  'repository.prepare': 'Preparazione repository',
  'repository.clone': 'Clonazione repository Git condiviso',
  'repository.fetch': 'Aggiornamento ref Git',
  'workspace.create': 'Creazione worktree',
  'workspace.reuse': 'Riuso worktree',
  'repository.ready': 'Repository pronto',
  'recipe.ready': 'Recipe caricata',
  'environment.start': 'Avvio Dev Container',
  'container.credentials': 'Preparazione credenziali container',
  'container.resume': 'Ripresa container esistente',
  'container.config.ready': 'Configurazione Dev Container pronta',
  'container.up': 'Dev Container CLI in esecuzione',
  'container.ready': 'Container avviato',
  'environment.ready': 'Dev Container pronto',
  'agent.start': 'Codex in esecuzione',
  'agent.ready': 'Codex completato',
  'checks.start': 'Verifiche in esecuzione',
  'checks.ready': 'Verifiche completate',
  'publish.start': 'Pubblicazione modifiche'
};
let selected = null;
let refreshing = false;
let eventTaskId = null;
let currentEvents = [];
token.value = sessionStorage.getItem('overlord-token') || '';
async function api(path) {
  const response = await fetch(path, {headers: {Authorization: 'Bearer ' + token.value}});
  if (!response.ok) throw Error(response.status === 401 ? 'Token non valido' : 'HTTP ' + response.status);
  return response.json();
}
function date(value) { return new Date(value).toLocaleString('it-IT'); }
function clearDetails() {
  document.getElementById('title').textContent = 'Seleziona task';
  document.getElementById('meta').textContent = '';
  document.getElementById('stage').textContent = '';
  document.getElementById('prompt').textContent = '';
  eventsList.replaceChildren();
}
function renderTasks(tasks) {
  tasksList.replaceChildren();
  if (!tasks.length) { tasksList.textContent = 'Nessun task.'; clearDetails(); return; }
  if (!tasks.some(task => task.id === selected)) selected = tasks[0].id;
  for (const task of tasks) {
    const button = document.createElement('button');
    button.className = 'task';
    button.setAttribute('aria-pressed', String(task.id === selected));
    const label = document.createElement('strong');
    label.textContent = task.projectId + ' · ' + task.status;
    const summary = document.createElement('span');
    summary.textContent = task.prompt.slice(0, 100);
    const updated = document.createElement('small');
    updated.className = 'muted';
    updated.textContent = date(task.updatedAt);
    button.append(label, summary, updated);
    button.onclick = () => { selected = task.id; void refresh(); };
    tasksList.append(button);
  }
}
function eventLabel(event) {
  if (event.type === 'run.progress') {
    if (event.body.startsWith('container.provisioning:')) return 'Dev Container in preparazione da ' + event.body.split(':')[1] + 's';
    return stages[event.body] || event.body;
  }
  if (event.type === 'agent.event') {
    try {
      const data = JSON.parse(event.body);
      return 'Codex · ' + (data.type || 'evento') + (data.item?.type ? ' · ' + data.item.type : '');
    } catch { return 'Codex · evento'; }
  }
  return ({'task.queued':'Task accodato','run.queued':'Follow-up accodato','run.started':'Run avviata',
    'run.warning':'Avviso','run.completed':'Run completata','run.failed':'Run fallita',
    'run.cancelled':'Run annullata','task.cancelled':'Task annullato','artifact.pr':'Pull request',
    'runtime.ready':'Ambiente pronto','runtime.failed':'Ambiente fallito',
    'runtime.stopped':'Ambiente fermato','runtime.unverified':'Ambiente non verificato',
    'runtime.stop_failed':'Arresto ambiente fallito',
    'runtime.cleanup_failed':'Pulizia ambiente fallita',
    'workspace.cleaning':'Rimozione worktree e container',
    'workspace.archived':'Workspace archiviato'})[event.type] || event.type;
}
function renderEvents(events) {
  eventsList.replaceChildren();
  for (const event of events.slice().reverse()) {
    const row = document.createElement('li');
    if (['run.failed', 'runtime.failed', 'runtime.unverified', 'runtime.stop_failed', 'runtime.cleanup_failed'].includes(event.type)) row.className = 'failed';
    if (event.type === 'run.progress') row.className = 'progress';
    const heading = document.createElement('strong');
    heading.textContent = eventLabel(event);
    const when = document.createElement('time');
    when.textContent = ' · ' + date(event.createdAt);
    row.append(heading, when);
    if (event.body && event.type !== 'run.progress') {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = 'Dettagli';
      const content = document.createElement('pre');
      content.textContent = event.body;
      details.append(summary, content);
      row.append(details);
    }
    eventsList.append(row);
  }
}
async function refresh() {
  if (refreshing || !token.value) return;
  refreshing = true;
  try {
    const tasks = await api('/tasks');
    renderTasks(tasks);
    const task = tasks.find(item => item.id === selected);
    if (task) {
      const detail = await api('/tasks/' + encodeURIComponent(task.id));
      if (eventTaskId !== task.id) { eventTaskId = task.id; currentEvents = []; eventsList.replaceChildren(); }
      const after = currentEvents.at(-1)?.id || 0;
      const newEvents = await api('/tasks/' + encodeURIComponent(task.id) + '/events?after=' + after);
      currentEvents.push(...newEvents);
      document.getElementById('title').textContent = task.projectId + ' · ' + task.status;
      document.getElementById('meta').textContent = task.sourceType + ' · ' + task.id +
        ' · workspace ' + detail.workspaceDetails.status + ' (' + task.workspaceId + ')' +
        ' · aggiornato ' + date(task.updatedAt);
      document.getElementById('prompt').textContent = task.prompt;
      const progress = currentEvents.filter(event => event.type === 'run.progress').at(-1);
      document.getElementById('stage').textContent = task.status === 'running'
        ? (progress ? (stages[progress.body] || progress.body) + ' · da ' +
          Math.floor((Date.now() - Date.parse(progress.createdAt)) / 1000) + ' s' : 'Avvio run')
        : task.status === 'queued' ? 'In coda' : task.status;
      if (newEvents.length) renderEvents(currentEvents);
    }
    message.textContent = 'Aggiornamento automatico ogni 3 secondi';
    message.className = 'muted';
    sessionStorage.setItem('overlord-token', token.value);
  } catch (error) {
    message.textContent = String(error);
    message.className = 'error';
    tasksList.replaceChildren();
    clearDetails();
  } finally { refreshing = false; }
}
document.getElementById('login').onsubmit = event => { event.preventDefault(); void refresh(); };
if (token.value) void refresh();
setInterval(() => { if (token.value) void refresh(); }, 3000);
</script>`;
