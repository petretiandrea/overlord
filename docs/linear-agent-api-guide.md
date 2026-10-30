# Integrazione Linear Agents per Overlord

Guida operativa per adapter Linear. Core Overlord rimane indipendente: riceve richieste, esegue task in Dev Container e pubblica eventi. Adapter traduce `AgentSessionEvent` in task e gli eventi Overlord in `AgentActivity`. Linear for Agents è ancora **Developer Preview**: verificare schema e SDK quando cambia versione. [Getting Started](https://linear.app/developers/agents)

## Contratto di interazione

- Identità agentica visibile, conferma immediata, stato leggibile, stop rispettato, responsabilità finale umana. Non attribuire all'agente proprietà umana del task. [AIG](https://linear.app/developers/aig)
- Linear crea `AgentSession` quando utente menziona agente o gli delega un issue. Stati visibili: `pending`, `active`, `error`, `awaitingInput`, `complete`, `stale`; Linear li deriva dall'ultima activity. Overlord non deve gestire direttamente stato sessione. [Developing the Agent Interaction](https://linear.app/developers/agent-interaction)
- Delega imposta `Issue.delegate`, non `assignee`: assignee umano conserva responsabilità. Scope `app:assignable` abilita delega; `app:mentionable` abilita menzioni. [Getting Started](https://linear.app/developers/agents)

## Installazione e token

1. Creare applicazione OAuth Linear, configurare URL callback e webhook HTTPS pubblico. Abilitare **Agent session events**; opzionali **Inbox notifications** e **Permission changes**. Nome e icona dell'app diventano identità agente. [Getting Started](https://linear.app/developers/agents), [Webhooks](https://linear.app/developers/webhooks)
2. Mandare admin workspace a `https://linear.app/oauth/authorize` con `response_type=code`, `client_id`, `redirect_uri`, `state`, scope minimi necessari e `actor=app`. `actor=app` installa app come attore workspace; non può richiedere `admin`. `actor=application` è modalità precedente. [Getting Started](https://linear.app/developers/agents), [OAuth actor authorization](https://linear.app/developers/oauth-actor-authorization)
3. Verificare `state` al callback. Scambiare `code` con POST `application/x-www-form-urlencoded` a `https://api.linear.app/oauth/token`; conservare `access_token`, `refresh_token`, scadenza e organizzazione. Access token dura 24 ore; aggiornare prima della scadenza, salvando nuovo refresh token. [OAuth 2.0 authentication](https://linear.app/developers/oauth-2-0-authentication)
4. Isolare credenziali per `organizationId`; associare ogni sessione alla sua installazione. Revoca OAuth arriva come webhook `OAuthApp`/`revoked`: cancellare o disabilitare credenziale e lavoro pendente relativo. [Interaction Best Practices](https://linear.app/developers/agent-best-practices), [Webhooks](https://linear.app/developers/webhooks)

## Ricezione webhook

### Tool Linear per agente

Nei run provenienti da Linear, Codex riceve MCP `overlord_linear`. Token temporaneo identifica sessione e viene revocato a fine run; token OAuth resta nell'adapter sull'host. Tool ammessi: `get_current_issue` (include stati del team), `create_issue` nel team corrente (opzionalmente sotto issue corrente), `update_current_issue` per titolo/descrizione/stato, `add_current_issue_comment`. Risposte ordinarie passano da `AgentActivity`.

- Leggere **byte originali** del body; verificare HMAC-SHA256 in `Linear-Signature` con signing secret, confrontare in tempo costante, controllare timestamp entro circa 60 secondi. Header `Linear-Timestamp` e campo JSON `webhookTimestamp` sono documentati; usare un riferimento coerente. `Linear-Delivery` identifica consegna, quindi usarlo per deduplica persistente. Verificare `organizationId` e app/installazione prima di instradare. [Webhooks](https://linear.app/developers/webhooks), [SDK Webhooks](https://linear.app/developers/sdk-webhooks)
- Persistire evento in inbox prima di rispondere `HTTP 200`, poi elaborarlo fuori dal request handler. Risposta entro **5 secondi**; Linear riprova consegne fallite fino a tre volte con backoff documentato. [Webhooks](https://linear.app/developers/webhooks), [Developing the Agent Interaction](https://linear.app/developers/agent-interaction)
- Elaborare `AgentSessionEvent` per singola sessione in ordine. `created` → nuovo loop; usare `promptContext` (issue, commenti, guidance) oppure campi strutturati `agentSession.issue`, `comment`, `previousComments`, `guidance`. `prompted` → aggiungere `agentActivity.body` alla conversazione. Questi eventi arrivano solo all'agente destinatario. [Developing the Agent Interaction](https://linear.app/developers/agent-interaction)
- Nel workspace di test, una menzione in un commento del progetto arriva come `AppUserNotification/projectCommentMention`, non come `AgentSessionEvent`. Linear rifiuta `agentSessionCreateOnComment` per quel commento con `Comment must be on an issue`; quindi questa superficie usa la sessione conversazionale Overlord e risposte nei commenti del progetto. Se l'agente richiede un workspace, l'adapter crea un issue nel progetto e chiama `agentSessionCreateOnIssue`; da lì prosegue il lifecycle Agent Session nativo. Le menzioni/deleghe sugli issue restano il flusso standard. [Developing the Agent Interaction](https://linear.app/developers/agent-interaction)
- All'arrivo di `created`, emettere `thought` o impostare URL esterno entro **10 secondi**, altrimenti UI segnala agente non responsivo. Activity successive possono arrivare entro **30 minuti**; stato `stale` è recuperabile con nuova activity. [Developing the Agent Interaction](https://linear.app/developers/agent-interaction), [Interaction Best Practices](https://linear.app/developers/agent-best-practices)

## Sessione e attività

| Evento Overlord | Operazione Linear | Nota |
| --- | --- | --- |
| task accettato | `agentActivityCreate` con `thought` | Conferma rapida, prima di clone/container. |
| avanzamento utile | `thought` oppure `action` | `action` richiede `action`, `parameter`; `result` opzionale. |
| input richiesto | `elicitation` | Può usare segnale `auth` o `select`. |
| risultato finale | `response` | Linear crea anche commento nel thread. |
| errore finale | `error` | Spiegare errore e stato reale. |
| PR pubblicata | `agentSessionUpdate` con `externalUrls` | URL con `label`; campo `externalUrls` sostituisce intero array. |

`agentActivityCreate` accetta `agentSessionId` e `content` con tipo `thought`, `action`, `elicitation`, `response` o `error`; `prompt` è scritto da utente, mai dall'agente. `body` supporta Markdown. `thought`/`action` possono essere `ephemeral`. [Developing the Agent Interaction](https://linear.app/developers/agent-interaction)

Overlord invia attività persistenti per preparazione worktree, provisioning Dev Container, avvio Codex, verifiche e cleanup. Durante `devcontainer up` lungo invia aggiornamento ogni 30 secondi. Eventi Codex diventano azioni sintetiche: modifiche file, test, commit, push e PR. Comandi, output, token e path host non vengono copiati nell'activity; azioni generiche sono limitate a una ogni 15 secondi. Dopo cleanup di task concluso, ultima activity mantiene tipo `response` o `error` coerente con risultato, evitando sessione Linear apparentemente attiva.

Ricostruire cronologia da `agentSession.activities`, non dai commenti modificabili: activities sono snapshot dell'input originale. Conservare anche ID/ordine locale per idempotenza del task. [Interaction Best Practices](https://linear.app/developers/agent-best-practices)

Quando delega umana avvia implementazione e issue non è già `started`, `completed` o `canceled`, Linear raccomanda spostamento al primo workflow state `started` per posizione. Se agente implementa senza `Issue.delegate`, impostare se stesso come delegate; per delega da automazione mantenere triage e lasciare assegnazione a umano. Queste sono raccomandazioni di prodotto, da applicare solo con policy progetto esplicita. [Interaction Best Practices](https://linear.app/developers/agent-best-practices)

## Segnali

- `prompt` con `signal: "stop"` → fermare subito esecuzione e ulteriori azioni. Dopo arresto, inviare **una** activity finale `response` o `error` per confermare. Non riprendere senza nuovo segnale chiaro. [Signals](https://linear.app/developers/agent-signals), [AIG](https://linear.app/developers/aig)
- `elicitation` con `signal: "auth"` e `signalMetadata.url` → collegamento account; `userId` e `providerName` opzionali. Al completamento, riprendere con `thought`. [Signals](https://linear.app/developers/agent-signals)
- `elicitation` con `signal: "select"` e `signalMetadata.options` → scelta guidata. Risposta arriva come normale `prompt`; utente può rispondere anche testo libero. [Signals](https://linear.app/developers/agent-signals)

## SDK o GraphQL manuale?

**Scelta per Overlord: `@linear/sdk` dentro adapter**, senza importarlo nel core. SDK espone schema tipizzato, accetta OAuth access token, offre `createAgentActivity`, accesso a activities e `LinearWebhookClient` per webhook. Supporta anche query GraphQL raw quando API in Developer Preview precede helper tipizzato. L'indipendenza del core dipende dal confine `LinearAdapter → Coordinator`, non dal client HTTP usato all'interno. [SDK Getting Started](https://linear.app/developers/sdk), [Developing the Agent Interaction](https://linear.app/developers/agent-interaction), [SDK Webhooks](https://linear.app/developers/sdk-webhooks), [SDK Advanced Usage](https://linear.app/developers/advanced-usage)

GraphQL manuale iniziale era scorciatoia per minimizzare dipendenze, **non** limite dello SDK. Ora [client Linear](../packages/linear/src/client.ts) usa SDK per activity, sessioni, organizzazione e URL; adapter mantiene un'interfaccia locale stretta. OAuth token exchange usa ancora POST form secondo documentazione; HTTP Express legge byte raw e verifica HMAC prima di mettere webhook in inbox. Queste parti devono rispettare timeout, deduplica e stop immediato, indipendentemente dal client GraphQL. Credenziali, inbox, outbox e mapping restano nel package `packages/linear/`; core e server non contengono logica Linear. Mapping si configura da `/setup` e persiste in SQLite. Per endpoint non coperti dallo SDK, usare `linearClient.client.rawRequest(...)` con query mirata. [SDK Advanced Usage](https://linear.app/developers/advanced-usage), [Webhooks](https://linear.app/developers/webhooks)

## Verifica adapter attuale

Queste voci descrivono codice al momento della stesura; **guida non dichiara completata integrazione live**.

Ordine di intervento consigliato: (1) testare webhook reali `created`, `prompted` e `prompt` con `signal: "stop"`; (2) aggiungere ricostruzione activities e revoca installazione; (3) applicare policy opzionali per delegate, workflow ed elicitation. `stop` è segnale su activity `prompt` ricevuta nel webhook `prompted`, non terza action webhook. [Developing the Agent Interaction](https://linear.app/developers/agent-interaction), [Signals](https://linear.app/developers/agent-signals)

- `packages/linear/src/client.ts` usa SDK per GraphQL; `http.ts` usa Express con parser raw sulla route webhook e verifica HMAC e header `Linear-Signature`, `Linear-Timestamp`, `Linear-Delivery`. `adapter.ts` coordina eventi; `store.ts` persiste credenziali, inbox e outbox in tabelle proprie. `src/server.ts` monta router opzionali senza import Linear. Il helper `LinearWebhookClient` è disponibile, ma handler dedicato preserva controllo su persistenza prima del 200 e stop sincrono. [Webhooks](https://linear.app/developers/webhooks), [SDK Webhooks](https://linear.app/developers/sdk-webhooks)
- `created` pubblica `thought` prima di avviare task, ma un riavvio, token refresh o retry può far superare finestra di 10 secondi. Serve misurare da consegna webhook e test end-to-end. [Interaction Best Practices](https://linear.app/developers/agent-best-practices)
- `prompted` usa solo body dell'ultimo webhook; manca rilettura delle `AgentActivity` per ricostruire cronologia immutabile dopo riavvio o consegna fuori ordine. [Interaction Best Practices](https://linear.app/developers/agent-best-practices)
- Adapter sottoscrive `AppUserNotification` oltre a `AgentSessionEvent`. Gestisce `projectCommentMention` con la piattaforma conversazionale; ignora `issueCommentMention` come trigger diretto per non duplicare la sessione nativa. La creazione di issue da una richiesta di workspace richiede un solo team associato al progetto Linear. Un'app già installata deve aggiornare la sottoscrizione webhook per ricevere `AppUserNotification`. Adapter non gestisce `OAuthApp`/`revoked` o `PermissionChange`; la revoca va gestita prima di installazioni multiworkspace affidabili. [Interaction Best Practices](https://linear.app/developers/agent-best-practices)
- `setExternalUrls` usa `addedExternalUrls` → URL PR si aggiunge senza sostituire risorse esistenti. [Developing the Agent Interaction](https://linear.app/developers/agent-interaction)
- Mancano aggiornamento workflow state/delegate, `elicitation`, segnali `auth`/`select`. Primi due richiedono policy; ultimi diventano necessari quando Overlord chiede input o account linking. [Interaction Best Practices](https://linear.app/developers/agent-best-practices), [Signals](https://linear.app/developers/agent-signals)
