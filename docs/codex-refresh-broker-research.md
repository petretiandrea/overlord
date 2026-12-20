# Broker del refresh Codex: fatti verificati

Research per [#18](https://github.com/petretiandrea/overlord/issues/18). Domanda: il controller può essere l'unico a rinnovare il login ChatGPT di Codex e dare a ogni Pod un `auth.json` con il solo access token, così i Work Codex girano in parallelo e il lease di ADR 0009 (`wayfinder/kubernetes`) si può togliere?

Fonti: codice di `openai/codex` al commit [`ad29dc1`](https://github.com/openai/codex/tree/ad29dc197acc3e38c27f01969b6826214825e188) (20 dicembre 2026) e documentazione OpenAI consultata lo stesso giorno. Abbreviazioni dei link:

- `manager.rs` = [`codex-rs/login/src/auth/manager.rs`](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/login/src/auth/manager.rs)
- `client.rs` = [`codex-rs/core/src/client.rs`](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/core/src/client.rs)
- CI/CD doc = [Maintain Codex account auth in CI/CD](https://developers.openai.com/codex/auth/ci-cd-auth)

## In breve

Sì, il broker è fattibile con `codex exec` così com'è, senza API interne:

- l'access token vale **10 giorni**;
- Codex non tenta il refresh finché mancano più di **5 minuti** a `exp`;
- se il refresh fallisce, Codex **continua** con il token vecchio finché il server non lo rifiuta;
- su un 401, Codex **rilegge `auth.json` dal disco** prima di tentare il refresh.

Il controller rinnova con `codex app-server` → `account/read { refreshToken: true }`, una chiamata documentata che non fa inferenza. I Pod ricevono `auth.json` senza refresh token. Un rinnovo non riuscito arriva come errore riconoscibile (exit 1 e messaggi fissi).

Restano due fatti da verificare con un esperimento:

1. se un refresh invalida gli access token emessi prima;
2. la durata del refresh token quando non viene usato.

## 1. Durata dei token

- **Access token: 10 giorni.** Non è documentato. È misurato sui claim JWT dell'`auth.json` locale del maintainer (refresh del 19 dicembre 2026): `access_token` `iat` 2026-12-19T08:27Z, `exp` 2026-12-29T08:27Z = 240 h. L'`id_token` vale 1 h, ma Codex lo usa solo per i claim (piano, account), non per autenticare le richieste.
- **Refresh token: durata non pubblicata.** Il codice conosce solo i motivi di rifiuto che restituisce l'IdP: `refresh_token_expired`, `refresh_token_reused`, `refresh_token_invalidated` ([`manager.rs` L253-L259](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/login/src/auth/manager.rs#L253-L259), [L1986-L2011](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/login/src/auth/manager.rs#L1986-L2011)). Quindi può scadere, ma non c'è un numero. La CI/CD doc dice solo che la sessione «non dura per sempre» e va riseminata se il refresh token è «revoked or expired».
- **Rotazione:** il refresh restituisce un nuovo `refresh_token`. Riusare quello vecchio dà `refresh_token_reused` («already used. Please log out and sign in again»). La CI/CD doc impone «one `auth.json` per runner or per serialized workflow stream» e «Do not share the same file across concurrent jobs».
- **8 giorni** (`TOKEN_REFRESH_INTERVAL`) è la soglia del refresh programmato su `last_refresh`. Vale solo se l'`exp` dell'access token non si legge: [`manager.rs` L3910-L3929](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/login/src/auth/manager.rs#L3910-L3929). La CI/CD doc cita «about 8 days», ma il criterio reale è `exp − 5 min` (`CHATGPT_ACCESS_TOKEN_REFRESH_WINDOW_MINUTES = 5`, [L252-L253](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/login/src/auth/manager.rs#L252-L253)).

## 2. Comportamento senza refresh token o con refresh fallito

**Refresh proattivo.** Ogni richiesta passa da `AuthManager::auth()` ([`manager.rs` L2853-L2867](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/login/src/auth/manager.rs#L2853-L2867)):

- se `exp` è a più di 5 minuti, non fa nulla;
- dentro la finestra fa un *guarded reload*: rilegge lo storage e, se il token sul disco è cambiato, usa quello senza fare il refresh ([L3708-L3756](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/login/src/auth/manager.rs#L3708-L3756));
- altrimenti chiama `POST https://auth.openai.com/oauth/token`;
- **se il refresh fallisce scrive solo un log** (`tracing::error!("Failed to refresh token")`) **e restituisce il token vecchio**. L'esecuzione non si ferma.

**Recupero su 401.** Quando il backend risponde 401, `UnauthorizedRecovery` fa due passi ([`manager.rs` L2183-L2365](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/login/src/auth/manager.rs#L2183-L2365)):

1. **Reload**: rilegge `auth.json`, se l'account id è lo stesso. Se il file è cambiato ritenta con il token nuovo.
2. **RefreshToken**: se il refresh fallisce in modo permanente, il fallimento resta in cache per quella credenziale e il turno termina con `CodexErr::RefreshTokenFailed` ([`client.rs` L3714-L3830](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/core/src/client.rs#L3714-L3830)).

Il refresh è un fallimento permanente se l'IdP risponde 401, `invalid_grant` 400 o uno dei codici `refresh_token_*`; gli altri errori sono transitori ([L1960-L1990](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/login/src/auth/manager.rs#L1960-L1990)).

**Refresh token vuoto.** Il caricamento non lo rifiuta: un login con refresh token vuoto esiste già, `from_external_access_token` costruisce `refresh_token: String::new()` ([L2040-L2060](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/login/src/auth/manager.rs#L2040-L2060)). Con `auth_mode: "chatgpt"` e refresh token vuoto, un refresh tentato fallisce sull'IdP (atteso: `invalid_grant`, non osservato) e si ricade nei due casi sopra.

**Conseguenze per il broker.** Un Pod con un access token che ha più vita residua della durata massima del run **non tenta mai il refresh**. Anche se lo tentasse e fallisse, continuerebbe fino al rifiuto del token.

Se il controller aggiorna l'`auth.json` del Pod prima di `exp − 5 min`, Codex lo adotta da solo, con il guarded reload o con il reload su 401. Questo vale solo se il file nel Pod cambia davvero: per esempio un Secret montato senza `subPath`, che kubelet aggiorna. Il meccanismo di Kubernetes non è oggetto di questa research.

Senza refresh token nel Pod, un 401 spurio non può ruotare il token del controller. Togliere il refresh token è quindi necessario, oltre che più sicuro.

## 3. Refresh dal controller: come, quota, termini

- **Comando Codex senza inferenza.** `codex app-server` espone `account/read` con `refreshToken: true`: «requests a proactive token refresh before returning. In managed auth mode this triggers the normal refresh-token flow» ([`app-server-protocol/src/protocol/v2/account.rs` L667-L678](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/app-server-protocol/src/protocol/v2/account.rs#L667-L678); implementazione in [`account_processor.rs` L1127-L1140](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/app-server/src/request_processors/account_processor.rs#L1127-L1140)).
  - Fa un refresh forzato, con rotazione e scrittura atomica di `auth.json`, senza chiamare il modello: non consuma quota.
  - Il v1 equivalente è `getAuthStatus { refreshToken: true }`.
  - `codex login status` invece **non** rinnova: carica e stampa ([`cli/src/login.rs` L565-L604](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/cli/src/login.rs#L565-L604)).
- **Alternativa che consuma quota.** `codex exec "Reply OK"` rinnova solo se il token è nella finestra dei 5 minuti. È il «keep-alive» suggerito dalla CI/CD doc.
- **Chiamata diretta all'endpoint.** È possibile: `POST https://auth.openai.com/oauth/token` con `grant_type=refresh_token`, `client_id=app_EMoamEEZ73f0CkXaXp7hrann`, corpo JSON ([`manager.rs` L1905-L1960](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/login/src/auth/manager.rs#L1905-L1960), [L2020-L2030](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/login/src/auth/manager.rs#L2020-L2030), [`login/src/oauth/client.rs` L98-L106](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/login/src/oauth/client.rs#L98-L106)). La CI/CD doc però lo esclude in modo esplicito: «without calling the OAuth token endpoint yourself», «the supported CI/CD strategy is not "call the refresh API yourself"». **Da non fare**: usare il client id di Codex fuori da Codex non è supportato.
- **Login esterno (`chatgptAuthTokens`).** È il broker che OpenAI ha costruito: l'host passa access token e account id, e su 401 l'app-server chiede un token nuovo all'host con `account/chatgptAuthTokens/refresh` ([`app-server/src/external_auth.rs`](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/app-server/src/external_auth.rs)). Però:
  - è marcato «**[UNSTABLE] FOR OPENAI INTERNAL USE ONLY - DO NOT USE**» ([`account.rs` L100-L104](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/app-server-protocol/src/protocol/v2/account.rs#L100-L104));
  - `codex exec` rifiuta la richiesta di refresh («not supported in exec mode», [`exec/src/lib.rs` L2805-L2813](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/exec/src/lib.rs#L2805-L2813)).

  Scartato.
- **`CODEX_ACCESS_TOKEN` non è un access token ChatGPT.** È un *personal access token* Enterprise (`AuthMode::PersonalAccessToken`, [`manager.rs` L441-L454](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/login/src/auth/manager.rs#L441-L454); [Codex auth doc](https://developers.openai.com/codex/auth), «Use Codex access tokens for enterprise automation»). ADR 0009 l'ha già escluso.
- **Termini.** I Terms of Use vietano di «share your account credentials or make your account available to anyone else» ([Terms of Use](https://openai.com/policies/row-terms-of-use/)). Il broker distribuisce un token dello stesso utente a processi dello stesso utente, come fa la CI/CD doc con i runner. Nessuna regola vieta più sessioni Codex parallele con lo stesso account; la regola «don't share across concurrent jobs» riguarda il refresh token che ruota.

  Con il broker la regola resta rispettata: un solo `auth.json` con refresh token, quello del controller, e un solo flusso che lo ruota. **Non verificato**: se OpenAI considera accettabile la distribuzione dell'access token. Nessun documento ne parla, né per vietarla né per permetterla.

## 4. Riconoscere un 401 a metà esecuzione

- **Exit code 1.** `codex exec` termina con exit 1 quando ha visto un errore ([`exec/src/lib.rs` L1864-L1868](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/exec/src/lib.rs#L1864-L1868)).
- **Eventi JSONL.** Con `--json` emette `{"type":"error","message":…}` e poi `{"type":"turn.failed","error":{"message":…}}` ([`exec_events.rs` L57-L96](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/exec/src/exec_events.rs#L57-L96), [`event_processor_with_jsonl_output.rs` L645-L655, L783-L802](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/exec/src/event_processor_with_jsonl_output.rs#L645-L655)). L'evento JSONL **non** porta `codex_error_info`: il campo strutturato `Unauthorized` ([`protocol/src/error.rs` L676](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/protocol/src/error.rs#L676)) esiste solo nel protocollo dell'app-server.
- **Messaggi fissi.** Il riconoscimento passa dal testo, che usa costanti ([`manager.rs` L254-L259](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/login/src/auth/manager.rs#L254-L259)):
  - `Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.`
  - `… because your refresh token was already used. …`
  - `… because your refresh token was revoked. …`
  - `Your access token could not be refreshed. Please log out and sign in again.` (con refresh token vuoto è il caso atteso)
  - `… because you have since logged out or signed in to another account. …`

  Un filtro sulla sottostringa `Your access token could not be refreshed` copre tutti i casi. Se non c'è nessun passo di recupero, per esempio con un login non ChatGPT, il 401 arriva come `unexpected status 401 …`.

## Cosa significa per ADR 0009

Il lease si può togliere con questo disegno:

1. Il controller tiene l'unico `auth.json` completo. Lo rinnova con `codex app-server` + `account/read {refreshToken:true}` quando la vita residua scende sotto una soglia, per esempio meno di 2 giorni, e almeno una volta ogni pochi giorni, così il refresh token non resta fermo.
2. A ogni avvio di un'esecuzione, il Pod riceve una copia con `refresh_token: ""`. Non serve write-back.
3. La durata massima di un'esecuzione deve restare ben sotto la vita residua minima garantita, altrimenti serve aggiornare il file nel Pod (vedi §2).
4. Il messaggio `Your access token could not be refreshed` → «login richiesto».

Da verificare con un esperimento prima di decidere:

- **Il refresh invalida gli access token già emessi?** Se sì, i Pod in volo prendono un 401 al primo refresh del controller. In quel caso servono il reload da file (Secret montato) oppure refresh fatti solo quando non ci sono esecuzioni attive.
- **Durata del refresh token non usato:** stabilisce l'intervallo massimo tra due refresh del controller.
- **Accettabilità per OpenAI** della distribuzione dell'access token a più processi: non documentata.
