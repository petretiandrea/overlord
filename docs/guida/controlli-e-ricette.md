# Controlli, ricette e agenti avanzati

Configurazione sotto `execution` in `orchestration.json` (o dalla console). Cambiare un valore
vale per i lavori successivi; permessi e backend richiedono riavvio.

## Ricette per repository (setup e verifica)

```json
"execution": {
  "repositories": {
    "acme/backend": {
      "setup": ["npm ci"],
      "verify": ["npm run lint", "npm test"],
      "timeoutMs": 600000
    },
    "*": { "setup": [], "verify": ["make test"] }
  },
  "requireVerification": true
}
```

- Chiavi: `owner/nome` oppure `*` (qualsiasi repository senza voce propria).
- **Setup**: eseguito una sola volta per checkout e per revisione dei comandi (marker in
  `/workspace/.overlord/`), subito dopo `checkout_repository`. L'esito (anche fallito) è nella
  risposta del tool; non blocca l'agente.
- **Verifica**: tool `run_verification {checkoutId}`. Overlord esegue i comandi nel checkout e
  registra sul Work risultato, esito e SHA del commit (`source: "overlord"`). Non è
  auto-dichiarata dall'agente.
- **`requireVerification`**: `create_pull_request` è negata finché ogni
  comando di verifica non è passato sull'**ultimo commit** e l'albero è pulito.
- Limite: `git push` e `gh pr create` nativi non passano dal gate (usano token App già emessi).
  Per bloccarli serve `requirePlanApproval` (nega i token) e, soprattutto, una protezione del branch
  su GitHub (ruleset con check obbligatori, App senza bypass).
- I comandi vengono solo dalla configurazione amministrativa, mai dal modello.

## Approvazione del piano

```json
"execution": { "requirePlanApproval": true }
```

L'agente ottiene `request_plan_approval`: deve prima `update_work_plan`, poi chiedere approvazione
e terminare il turno. Finché non c'è approvazione sono negati push gestito, PR gestita e **token
GitHub per `git`/`gh` nativi**. In console compare il pannello "Approvazione piano richiesta";
`POST /work/:id/approval {decision: "approve"|"reject", note}` avvia il turno successivo.
Un rifiuto torna all'agente con la nota; può proporre un nuovo piano.

Limite: l'approvazione governa la **pubblicazione**, non le modifiche locali nel workspace isolato.

## Browser nell'ambiente

1. Build immagine: `docker build -t overlord-default:browser-node24 packages/codex/browser`
   (l'avvio la costruisce da solo se un ambiente docker la referenzia; serve prima l'immagine
   base `overlord-default:codex-node24`).
2. Aggiungi un ambiente con `capabilities: ["exec", "browser"]` e
   `configuration.image = "overlord-default:browser-node24"`, poi usalo in una regola.
3. Gli agenti ricevono il server MCP `playwright-mcp` (Chromium headless). Screenshot in
   `/workspace/.overlord/screenshots`; **non** vengono caricati automaticamente su Work o PR.

Se l'immagine non contiene `playwright-mcp` l'esecuzione fallisce con `unsupported_capability`.
Non incluso nel seed: l'immagine pesa centinaia di MB e allungherebbe il primo avvio.

## Agente Claude Code

Nella pagina Agenti scegli «Claude Code» (modelli: `sonnet`, `opus`, `haiku`; nessun effort).

- Credenziale nel **controller** (mai in DB/config): `CLAUDE_CODE_OAUTH_TOKEN` (da
  `claude setup-token`) oppure `ANTHROPIC_API_KEY`. Esattamente una.
- `execution.allowedCredentials` deve includere `claude.login` (il seed lo contiene; configurazioni
  già persistite vanno aggiornate).
- L'immagine di esecuzione deve contenere la CLI (`@anthropic-ai/claude-code`): ricostruire
  `overlord-default:codex-node24` se creata prima di questa versione.
- Stessi strumenti di Codex: repository, Linear MCP, `gh`/Git con token App, piano e verifiche.
