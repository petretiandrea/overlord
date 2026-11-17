# API pubblica e canali di ingresso

Tutte le rotte protette richiedono `Authorization: Bearer $OVERLORD_API_TOKEN`. Gli errori hanno la
forma `{ "error": "..." }` (404 non trovato, 409 conflitto, 422 richiesta non valida).

## Lavori

| Metodo e percorso            | Scopo                                                                                                                                                                                                                |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /work`                 | Crea un lavoro: `{prompt, agentId, environmentId, workspaceId?, bindingId?, idempotencyKey?, repositoryHints?}`. Con la stessa `idempotencyKey` e lo stesso corpo restituisce lo stesso lavoro; corpo diverso → 409. |
| `GET /work`                  | Elenco lavori.                                                                                                                                                                                                       |
| `GET /work/:id`              | Dettaglio: input, esecuzioni (con `usage`), outbox, workspace, `recovery`.                                                                                                                                           |
| `GET /work/:id/events`       | Stream SSE: invia l'intero dettaglio a ogni cambiamento (attività, piano, stato). Heartbeat ogni 15 s. Con `curl -N` o `fetch` con header di autorizzazione.                                                         |
| `GET /work/:id/diff`         | Modifiche (`git status`/`diff`) dei repository del workspace, sola lettura. Solo mentre un'esecuzione è in corso (409 altrimenti).                                                                                   |
| `POST /work/:id/turns`       | Messaggio successivo `{prompt, idempotencyKey?}`. Se l'agente sta lavorando viene accodato e letto al turno successivo (non interrompe il turno in corso).                                                           |
| `POST /work/:id/approval`    | `{decision: "approve"\|"reject", note?}` per l'approvazione del piano.                                                                                                                                               |
| `POST /work/:id/reconcile`   | Verifica in sola lettura le consegne esterne.                                                                                                                                                                        |
| `GET /usage`                 | Token, costo e tempo per lavoro, per agente e totali.                                                                                                                                                                |
| `GET/POST/DELETE /knowledge` | Note per repository (`{repository?, text}`), vedi sotto.                                                                                                                                                             |
| `GET /health`                | `{ok, engine}`; 503 se il motore non è sano.                                                                                                                                                                         |

## Seguire le PR (GitHub webhook)

1. Imposta `GITHUB_WEBHOOK_SECRET` nel controller.
2. Nella GitHub App: URL webhook `https://<host>/github/webhook`, stesso segreto, permessi
   _Pull requests_, _Issues_ e _Checks_ in lettura, eventi `pull_request_review`,
   `pull_request_review_comment`, `issue_comment`, `check_run`, `issues`.
3. Le PR create da Overlord sono registrate sul lavoro. Review (con testo o richiesta di modifiche),
   commenti e check falliti (`failure`, `timed_out`, `action_required`) **riaprono il lavoro** con un
   nuovo turno. I messaggi dei bot sono ignorati. Limite: `execution.maxFollowUps` (default 3) per PR;
   oltre il limite l'evento viene ignorato.

Il manifest di creazione automatica della App non abilita ancora il webhook: configuralo a mano.

## Costi e budget

`execution.budget` (tutti opzionali): `maxTokens`, `maxCostUsd`, `maxExecutions`, `maxMinutes`, sommati
sulle esecuzioni **già concluse** del lavoro. Al superamento la nuova esecuzione fallisce con
«Budget del lavoro superato» e il lavoro richiede intervento. Il controllo avviene all'avvio di una
esecuzione, non a metà turno: un singolo turno può superare il limite. Claude Code riporta il costo in
USD; Codex solo i token. Console → «Costi».

## Conoscenza e playbook

- **Playbook** (`execution.playbooks`): `{id, match, instructions}`. Se la regex (case-insensitive)
  corrisponde alla prima richiesta del lavoro, le istruzioni entrano nel prompt fidato.
- **Note** (`/knowledge`): globali o per repository (`owner/nome`); un lavoro le riceve se un suo
  `repositoryHints` contiene il repository. Quelle degli amministratori sono istruzioni di progetto.
- **Memoria degli agenti**: lo strumento `remember_note` salva fatti brevi per i lavori futuri. Sono
  mostrati come _indizi non verificati_, mai come istruzioni, rifiutano segreti evidenti e sono
  limitate a 30 per ambito. Eliminale con `DELETE /knowledge/:id`.
- Tutto è fissato all'avvio della sessione del lavoro: modifiche successive valgono per i lavori nuovi.

## Canali di ingresso

Configurazione in `execution.channels`; `allowedUsers` vuoto nega tutti.

```json
"channels": {
  "github": { "agentId": "developer", "environmentId": "docker", "allowedUsers": ["alice"],
              "allowedRepositories": ["acme/backend"] },
  "slack":  { "agentId": "developer", "environmentId": "docker", "allowedUsers": ["U0123ABCD"] }
}
```

- **GitHub issue**: un commento `/overlord <richiesta>` su una issue (non su una PR) oppure l'etichetta
  `overlord` avvia un lavoro con titolo e testo dell'issue; usa lo stesso webhook sopra. Il
  risultato viene riportato dall'agente con `gh issue comment`.
- **Slack**: `SLACK_SIGNING_SECRET` (obbligatorio) e `SLACK_BOT_TOKEN` (facoltativo, per la risposta di
  presa in carico). Events API → `https://<host>/slack/events`, evento `app_mention`. La firma e la
  finestra di 5 minuti sono verificate. Overlord risponde solo con «Preso in carico»; il risultato
  finale **non** viene ancora pubblicato su Slack.
- Ogni evento ha una chiave di idempotenza: le riconsegne non duplicano i lavori.
