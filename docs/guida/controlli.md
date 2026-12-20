# Controlli e agenti avanzati

Configurazione sotto `execution` in `orchestration.json` (o dalla console). Cambiare un valore
vale per i lavori successivi; permessi e backend richiedono riavvio.

## Setup e verifica

Si definiscono nel blueprint dell'ambiente (`setup`, `verify`): vedi [Ambienti](ambienti.md).
Qui resta il criterio di pubblicazione:

```json
"execution": { "requireVerification": true }
```

- **`run_verification {checkoutId}`**: Overlord esegue i comandi `verify` nel checkout e registra sul
  Work risultato, esito e SHA del commit (`source: "overlord"`), non auto-dichiarati dall'agente.
- **`requireVerification`**: `create_pull_request` è negata finché ogni comando non è passato
  sull'**ultimo commit** e l'albero è pulito.
- Limite: `git push` e `gh pr create` nativi non passano dal gate. Per bloccarli serve
  `requirePlanApproval` (nega i token) e, soprattutto, una protezione del branch su GitHub.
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

Un ambiente con `capabilities: ["exec", "browser"]` installa Playwright nel proprio blueprint (vedi
[Ambienti](ambienti.md)). Gli agenti ricevono il server MCP `playwright-mcp` (Chromium headless).
Screenshot in `/workspace/.overlord/screenshots`; **non** vengono caricati su Work o PR. Se
l'immagine non contiene `playwright-mcp` l'esecuzione fallisce con `unsupported_capability`.

## Agente Claude Code

Nella pagina Agenti scegli «Claude Code» (modelli: `sonnet`, `opus`, `haiku`; nessun effort).

- Credenziale: si incolla in **Connessioni → Claude Code** (token da `claude setup-token`). Viene salvata nel controller in un file `0600`, mai in DB/config, e non è mai restituita dalle
  API. In alternativa, variabile `CLAUDE_CODE_OAUTH_TOKEN` dell'ambiente del
  controller (la credenziale salvata ha la precedenza). `ANTHROPIC_API_KEY` non è supportata (ADR 0009):
  con la sola chiave API il controllo di prontezza indica di impostare il token OAuth.
- `execution.allowedCredentials` deve includere `claude.login` (il seed lo contiene; configurazioni
  già persistite vanno aggiornate).
- La `base` del blueprint deve contenere la CLI (`@anthropic-ai/claude-code`): ricostruire
  `overlord-default:codex-node24` se creata prima di questa versione.
- Stessi strumenti di Codex: repository, Linear MCP, `gh`/Git con token App, piano e verifiche.
