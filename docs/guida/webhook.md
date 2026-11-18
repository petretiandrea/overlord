# Webhook generici

Per avviare un Work da qualunque servizio che firmi il corpo con HMAC-SHA256 (Linear, Sentry,
Stripe-like, strumenti interni) si aggiunge una sorgente in `execution.webhooks` di
`orchestration.json`. Nessun codice e nessun riavvio: si modifica dalla pagina Automazioni (vedi sotto).

```json
"webhooks": [
  {
    "id": "sentry",
    "secretEnv": "SENTRY_WEBHOOK_SECRET",
    "signatureHeader": "sentry-hook-signature",
    "eventPath": "action",
    "events": ["created"],
    "filters": [{ "path": "data.issue.level", "equals": "error" }],
    "template": "Errore {{data.issue.title}} in {{data.issue.project.slug}}\n{{data.issue.culprit}}",
    "idempotencyPath": "data.issue.id",
    "agentId": "developer",
    "environmentId": "codex-default"
  }
]
```

1. Esporta il segreto nell'ambiente del controller (`SENTRY_WEBHOOK_SECRET=...`). Il segreto non
   sta mai in configurazione, database o prompt, e l'agente non lo vede.
2. Nel servizio imposta come URL `https://<host>/webhooks/<id>`.
3. La firma è l'HMAC-SHA256 esadecimale del corpo grezzo, con o senza prefisso `sha256=`, nell'header
   `signatureHeader` (default `x-signature-256`; Linear usa `linear-signature`).

| Campo                                | Significato                                                              |
| ------------------------------------ | ------------------------------------------------------------------------ |
| `eventPath` + `events`               | Valore del payload che deve essere uno dei `events`                      |
| `filters`                            | Tutti veri: `equals`, `notEquals`, `contains`, `matches`, `exists`       |
| `template`                           | Testo del compito; `{{percorso.nel[0].payload}}`, valori troncati a 6000 |
| `idempotencyPath`                    | Percorso che identifica l'evento; senza, hash del corpo                  |
| `timestampPath` + `toleranceSeconds` | Scarta eventi vecchi (secondi o millisecondi), contro i replay           |
| `agentId`, `environmentId`, ...      | Dove gira il Work (come i canali Slack/GitHub)                           |

Percorsi: `a.b[0].c`. Le espressioni regolari sono limitate a 300 caratteri e applicate ai primi 4000
del valore.

**Limiti, da sapere**

- È a senso unico: avvia un Work, ma non risponde al servizio. Per leggere e rispondere serve un
  provider (vedi sotto).
- Ogni evento accettato avvia un nuovo Work; non c'è raggruppamento per risorsa.
- Il contenuto del payload è non fidato: la richiesta all'agente lo dichiara dato e non istruzione,
  ma scrivi il template in modo che non lo presenti come comando.
- Una sorgente sconosciuta e una senza segreto configurato rispondono entrambe 404.

## Provider

Per integrare un servizio in modo completo (eventi in ingresso, risposte, credenziali, tool) si
implementa il contratto `Provider` (`src/providers.ts`) e lo si registra in `src/main.ts`:

```ts
interface Provider {
  id: string;
  publishers?(host: ProviderHost): void | Promise<void>; // uscita: outbox
  http?(host: ProviderHost): HttpExtension | HttpExtension[] | undefined; // ingresso
}
```

GitHub, Linear, Slack e i webhook generici sono provider built-in (`src/builtin-providers.ts`).
È codice del controller, non un plugin: vedi [ADR 0006](../adr/0006-provider.md).

## Lavori pianificati

`execution.schedules` avvia un Work a orari fissi (cron a 5 campi, **sempre in UTC**):

```json
"schedules": [
  {
    "id": "report-settimanale",
    "cron": "0 7 * * 1",
    "prompt": "Riassumi le PR aperte e le issue critiche del repository.",
    "agentId": "developer",
    "environmentId": "codex-default",
    "repositoryHints": ["https://github.com/acme/backend.git"]
  }
]
```

Campi cron: minuto, ora, giorno del mese, mese, giorno della settimana (0 o 7 = domenica);
supportati `*`, liste `1,15`, intervalli `8-10` e passi `*/15`. Se sia giorno del mese sia giorno
della settimana sono limitati, basta che uno dei due corrisponda (cron classico).

- Ogni coppia pianificazione-minuto ha una chiave di idempotenza fissa: un riavvio o un secondo
  controller non creano mai due Work per lo stesso orario.
- **Gli orari persi non si recuperano.** Se il controller è spento alle 07:00, quel lavoro non parte
  al riavvio. Un tick in ritardo valuta comunque gli ultimi 5 minuti.
- Ogni esecuzione avvia un nuovo Work; se il precedente è ancora in corso, non viene fermato.
- `enabled: false` sospende una
  pianificazione senza toglierla.

## Dove va la risposta

Il risultato finale di un Work avviato da un canale torna **dove è partita la richiesta**, salvo diversa
indicazione:

| Origine                 | Risposta predefinita                                | Per cambiarla                        |
| ----------------------- | --------------------------------------------------- | ------------------------------------ |
| Linear                  | Commento sul ticket (come prima)                    | `postExecution.comment` della regola |
| Menzione Slack          | Nel thread della menzione (serve `SLACK_BOT_TOKEN`) | `channels.slack.reply: false`        |
| Issue/commento GitHub   | Commento sulla issue (non più `gh issue comment`)   | `channels.github.reply: false`       |
| Webhook, pianificazione | Nessuna                                             | `reply` nella sorgente               |

`reply` esplicito per webhook e pianificazioni:

```json
"reply": { "provider": "slack", "channel": "C0123456", "thread": "1731900000.000100" }
"reply": { "provider": "github", "repository": "acme/backend", "issue": 42 }
```

`thread` è opzionale (senza, il messaggio va in cima al canale).

Requisiti: `reply.post` in `execution.allowedActions`; `slack.write` in `allowedCredentials` per Slack,
`github.write` per GitHub (il token ha solo `issues:write` e `contents:read` sul repository).
Il seed `deploy/orchestration.json` li include.

- La destinazione è fissata alla creazione del Work: l'agente non può dirottare la risposta (la
  policy confronta publisher e destinazione con quelle salvate).
- GitHub è idempotente: un marker nascosto nel commento evita doppioni sui retry.
- Slack non è interrogabile per chiave: se la consegna fallisce non si riprova da soli, il lavoro va
  in "richiede attenzione".
- Anche un'esecuzione fallita pubblica la risposta, con il motivo.

## Console: pagina Automazioni

La pagina **Automazioni** (menu laterale) mostra e modifica tutto questo senza toccare il JSON:

- **Provider**: per GitHub, Slack, Linear, webhook e pianificazioni mostra se i segreti sono presenti
  (mai il valore), gli URL da registrare nel servizio esterno e l'ultima attività (ultima consegna di
  ogni webhook, prossimo avvio di ogni pianificazione).
- **Webhook** e **Pianificazioni**: elenco, creazione, modifica ed eliminazione. I filtri si scrivono
  una riga per volta (`percorso = valore`, `!=`, `~` regex, `contains`, `exists`/`missing`).
- **Canali**: Slack e GitHub (agente, ambiente, utenti consentiti, risposta nel thread).

**Le modifiche valgono subito, senza riavvio**, ma solo per queste tre sezioni (`channels`, `webhooks`,
`schedules`). Il resto di `execution` (permessi, credenziali, budget...) e i segreti restano a riavvio,
di proposito: chi ha il token API può cambiare _chi_ avvia lavori e _da dove_, non cosa possono fare.
API: `GET/PUT /automation` (con `expectedRevision`, come le altre definizioni).
