# Isolamento e sicurezza

Stato verificato leggendo `packages/docker/src/execution-backend.ts` e la configurazione.

## Cosa c'è

- **Contenitore Docker per esecuzione**: filesystem root in sola lettura, `--cap-drop ALL`,
  `no-new-privileges`, utente non root, `--pids-limit 256`, `/tmp` in tmpfs da 256 MiB,
  CPU e memoria per definizione di ambiente (validate), solo il workspace montato in `/workspace`.
- **Rete**: `none` di default. `egress` richiede `execution.allowNetworkEgress` ed è tutto o niente
  (rete `bridge`): non c'è una lista di destinazioni consentite.
- **Segreti**: restano nel controller, token a vita breve via broker, output redatto
  ([ADR 0004](../adr/0004-segreti.md)).
- **Pubblicazione**: verifica obbligatoria e approvazione del piano opzionali
  ([ADR 0005](../adr/0005-controlli-pubblicazione.md)).
- **Ingressi esterni**: webhook GitHub e Slack firmati (HMAC, finestra temporale per Slack); i canali
  accettano solo utenti elencati.

## Cosa manca (non fatto)

- **Egress controllato**: nessuna allowlist di host; chi abilita la rete la apre per intero.
- **Limiti di disco e I/O** oltre a CPU, memoria e processi; nessun profilo seccomp personalizzato.
- **Repository non fidati**: non c'è una modalità dedicata con limiti più stretti per repository.
- **Windows**: nessun hardening delle ACL sui file di stato in `OVERLORD_DATA_DIR`; il controller
  è pensato per girare in Docker su Linux.
- Il gate di verifica non copre `git push`/`gh pr create` nativi senza approvazione del piano.

## Accesso GitHub dell'agente

- L'agente usa `git` e `gh` nativi. Il token è della GitHub App, limitato a **un repository** e ai
  **permessi minimi** richiesti, **mai condiviso** tra esecuzioni e **revocato** (`DELETE
/installation/token`) alla fine dell'esecuzione. Le operazioni interne (clone, verifica) usano un
  token in sola lettura (`contents: read`); la creazione PR `pull_requests: write` + `contents: read`.
- I permessi dell'agente si configurano in `execution.github`:

```json
"github": {
  "permissions": { "contents": "write", "pull_requests": "write" },
  "repositories": { "acme/docs": { "contents": "write", "issues": "write" } }
}
```

Chiavi ammesse: `contents`, `pull_requests`, `issues`, `checks`, `statuses`, `actions` (`read` o
`write`). Il permesso deve essere concesso anche alla App su GitHub, altrimenti il token non viene
emesso. `gh issue comment` (canale GitHub, T15) richiede `issues: write`.

**Leggere la CI di una PR.** Perché l'agente veda gli esiti dei check (`gh pr checks`, log dei run)
servono `checks`, `statuses` e `actions` in `read`. Le App create dalla console li chiedono già; una App
creata prima va aggiornata a mano: su GitHub, _Settings → Developer settings → GitHub Apps →_ la tua App →
_Permissions_, imposta Checks, Commit statuses e Actions su _Read-only_ e accetta la modifica
nell'installazione. Poi aggiungi `checks`/`statuses`/`actions: "read"` a `execution.github.permissions` e
riavvia. Se manca il permesso GitHub risponde 422 e nessun token viene emesso.

- Niente tool `push_repository`. `create_pull_request` controlla che la branch assegnata sul
  remoto coincida con `HEAD` e che ogni nuovo commit abbia autore e committer del bot della App.
- Il resto del perimetro lo impone GitHub: protezione del branch di default, check obbligatori,
  nessun bypass per la App. Overlord non può impedire un `git push` nativo su un branch non protetto.

## Cosa riceve l'agente (harness)

- **Fiducia**: Claude Code parte con `--setting-sources user --strict-mcp-config`, quindi `CLAUDE.md`,
  `.claude/` (regole, skill, impostazioni) e `.mcp.json` dei repository **non** entrano nel contesto.
  Verificato con un proxy di cattura (senza i flag arrivavano al modello se presenti nella cartella
  di lavoro). Codex ha `project_doc_max_bytes=0` per gli `AGENTS.md`. Non verificato per Codex: altri
  file di progetto come `.codex/`.
- **Tool**: server MCP `overlord_repositories` (repository + lavoro, filtrati per policy), `linear` solo
  per lavori Linear, `playwright` solo con la capability `browser`.
- **Prompt a strati**: base statica breve e una sezione per ogni capability presente
  (`trustedAgentContext`). Lo stato del turno (piano, approvazione, verifiche) viaggia con il turno
  (`workProgressContext`), non nel prompt di sistema, che Claude Code può fissare alla prima richiesta.
- **Skill**: i playbook (`execution.playbooks`, campo `description` facoltativo) diventano skill a
  richiesta. Claude Code: `CLAUDE_CONFIG_DIR/skills/<id>/SKILL.md` (solo la descrizione sta nel prompt,
  il testo si carica quando serve; verificato). Codex non ha le skill: file in
  `/tmp/overlord-codex/skills/` e un indice nel prompt. Quelle pertinenti alla richiesta sono
  segnalate come tali.
