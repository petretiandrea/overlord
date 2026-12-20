# 0009 Login Codex in lease: una sola esecuzione Codex alla volta

## Contesto

Codex si autentica con il login ChatGPT (`auth.json` da `codex login --device-auth`). Il refresh
token ruota e il riuso viene rifiutato (`refresh_token_reused`); OpenAI chiede di non condividere lo
stesso file tra job concorrenti. Oggi ogni ambiente riceve una copia dell'`auth.json` del controller,
Codex la rinnova dentro l'ambiente e il token nuovo non torna mai indietro: con più Work Codex in
parallelo (già con Docker, `maxConcurrent` = 2) il primo refresh invalida le altre copie, compresa
quella del controller. Le alternative stateless (`CODEX_API_KEY`, `CODEX_ACCESS_TOKEN`) sono state
scartate: Overlord usa solo i login degli agenti (ChatGPT per Codex, token OAuth per Claude).

## Decisione

1. **Un login per agente**: Codex = login ChatGPT, Claude = token OAuth (`CLAUDE_CODE_OAUTH_TOKEN`).
   Nessuna API key: `ANTHROPIC_API_KEY` esce da `ClaudeCredentials`, `CODEX_API_KEY` e
   `CODEX_ACCESS_TOKEN` non entrano.
2. **Lease per esecuzione**: al più un'esecuzione Codex attiva per login ChatGPT. Il lease si prende
   all'avvio dell'esecuzione e si rilascia dopo il write-back, non per tutta la vita del Work.
3. **Attesa nello scheduler**: il lease è uno slot di capacità (fisso a 1, non configurabile); chi
   non lo ottiene resta in coda con un motivo visibile, non fallisce.
4. **Copia fresca e write-back**: a ogni avvio il controller sovrascrive l'`auth.json`
   dell'ambiente con la propria copia; a fine esecuzione (successo, errore o cancel) lo rilegge e lo
   salva in modo atomico se valido e più recente (`last_refresh`).
5. **Write-back perso = nuovo login**: se il refresh avviene e il write-back no (Pod morto, restart
   del controller, exec caduto), l'errore di autenticazione segna il login come "login richiesto"
   (UI e `ReadinessCheck`) e l'esecuzione fallisce come `policy_denied`, non ritentabile. Nessun
   recupero dal PVC.
6. **Nessun keep-alive**: il token resta fresco grazie alle esecuzioni; il refresh dal controller
   è rimandato alla research sul broker.
7. **Indipendente dal backend**: vive nel livello credenziali del controller; i backend ricevono
   solo ciò che il controller passa (env o Secret del Work).

## Conseguenze

- I Work Codex sono serializzati tra loro; Claude e gli altri agenti restano paralleli.
- La UI mostra lo stato del login Codex (attivo / in uso dal Work X / login richiesto) e il pulsante
  per il login device-code; per Claude solo il campo del token OAuth.
- Un broker (refresh solo nel controller, Pod con il solo access token) renderebbe Codex parallelo:
  dipende da fatti su Codex ancora da verificare, vedi la research dedicata sulla mappa Kubernetes.
