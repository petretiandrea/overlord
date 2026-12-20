# Login Codex dalla UI senza `auth.json` montato

Ricerca per [#13](https://github.com/petretiandrea/overlord/issues/13), figlio della mappa [#3](https://github.com/petretiandrea/overlord/issues/3). Data: 2026-12-20.
Codice sorgente letto su `openai/codex` al commit [`ad29dc1`](https://github.com/openai/codex/tree/ad29dc197acc3e38c27f01969b6826214825e188). Abbreviazione nei link: `L` = `codex-rs/login/src`.

## In breve

- **Il login dalla UI si può fare, e Overlord lo fa già.** `src/setup.ts` lancia `codex login --device-auth` con `CODEX_HOME=<dataDir>/codex-home`, cioè sul PVC. Il flusso device-code non usa la callback su localhost, quindi funziona da un Pod senza browser. **Non serve montare un `auth.json`.** `OVERLORD_CODEX_AUTH_FILE` resta solo come seed opzionale.
- **Il problema vero è la distribuzione, non il login.** Il refresh token ChatGPT **ruota** e il riuso è rilevato (`refresh_token_reused`). OpenAI scrive in modo esplicito: *"Do not share the same file across concurrent jobs or multiple machines."* Con un Secret per Work che copia lo stesso `auth.json` in più Pod, il primo Pod che fa refresh invalida tutte le altre copie, compresa quella del controller. Oggi le copie non vengono riscritte indietro.
- **Per più Work in parallelo, OpenAI indica due credenziali senza stato:** `CODEX_API_KEY`/API key (raccomandata per l'automazione) e `CODEX_ACCESS_TOKEN` (Codex access token, solo per ChatGPT Business o Enterprise). Entrambe stanno bene in una env di un Secret per Work.

## 1. Login headless

- **Device code.** `codex login --device-auth`. È in beta e va abilitato nelle impostazioni di sicurezza di ChatGPT (account personale) o dall'admin (workspace) ([docs auth](https://learn.chatgpt.com/docs/auth), sezione "Headless devices").
  - Flusso: `POST {issuer}/api/accounts/deviceauth/usercode` → l'utente apre `{issuer}/codex/device` e inserisce il codice → la CLI fa polling su `/deviceauth/token` fino a 15 minuti → scambio PKCE del codice con i token ([`L/device_code_auth.rs`](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/login/src/device_code_auth.rs)).
  - La CLI stampa URL e codice su stdout. Overlord li legge già e li mostra nella UI (`src/setup.ts`).
- **Browser OAuth.** `codex login` apre una callback su `localhost:1455`. Da un Pod servirebbe un port-forward, quindi non va bene per la UI.
- **App-server.** `codex app-server` espone `account/login/start` con `type: "chatgptDeviceCode"`, che restituisce `verificationUrl` e `userCode` ([`account.rs`](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/app-server-protocol/src/protocol/v2/account.rs)). È un'alternativa strutturata al parsing di stdout. Overlord usa già app-server per l'elenco dei modelli.
- **Esclusa: `chatgptAuthTokens`.** È la modalità in cui un host esterno fornisce i token e risponde a `account/chatgptAuthTokens/refresh`. Il codice la marca *"[UNSTABLE] FOR OPENAI INTERNAL USE ONLY - DO NOT USE"*.

## 2. Forma di `auth.json`

Struttura `AuthDotJson` ([`L/auth/storage.rs`](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/login/src/auth/storage.rs)):

```jsonc
{
  "auth_mode": "chatgpt",            // oppure apikey, personalAccessToken, agentIdentity, …
  "OPENAI_API_KEY": null,             // valorizzato nella modalità API key
  "tokens": {                          // TokenData, L/token_data.rs
    "id_token": "<JWT>",               // email, piano, account id
    "access_token": "<JWT>",
    "refresh_token": "<opaco>",
    "account_id": "…"
  },
  "last_refresh": "2026-…Z",
  "personal_access_token": null,       // Codex access token salvato con login --with-access-token
  "agent_identity": null
}
```

- Le modalità sono elencate in `AuthMode` ([`protocol/src/auth.rs`](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/protocol/src/auth.rs)): `apikey`, `chatgpt`, `chatgptAuthTokens`, `headers`, `agentIdentity`, `personalAccessToken`, `bedrock*`.
- Dove si salva lo decide `cli_auth_credentials_store`: `file`, `keyring`, `auto` o `ephemeral`. In un container serve `file`. Il file va trattato come una password ([docs auth](https://learn.chatgpt.com/docs/auth)).

## 3. Refresh: quando avviene e chi riscrive il file

- **Quando** ([`L/auth/manager.rs`](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/login/src/auth/manager.rs)):
  - **Proattivo:** se l'`exp` dell'access token cade entro 5 minuti (`CHATGPT_ACCESS_TOKEN_REFRESH_WINDOW_MINUTES = 5`).
  - **Programmato:** se `last_refresh` ha più di 8 giorni (`TOKEN_REFRESH_INTERVAL = 8`).
  - **Su 401:** prima la CLI ricarica il file dal disco, se l'account coincide. Solo dopo usa il refresh token.
  - L'endpoint è `POST https://auth.openai.com/oauth/token` con il client_id pubblico della CLI.
- **Chi riscrive:** il processo Codex stesso salva i nuovi token e `last_refresh` in `auth.json`. La guida CI/CD dice: *"run Codex and persist the updated auth.json"*, non chiamare l'API di refresh a mano. Dice anche di fare il seed *"only if it is missing"* ([CI/CD auth](https://learn.chatgpt.com/docs/auth/ci-cd-auth)). Qualsiasi `codex exec` può fare il refresh, e un job settimanale di keep-alive "is usually enough".
- **Rotazione:** il codice gestisce gli errori `refresh_token_expired`, `refresh_token_reused` e `refresh_token_invalidated`. Il messaggio per il riuso è: *"your refresh token was already used. Please log out and sign in again"*. Il refresh token quindi è monouso.
- **Concorrenza tra processi:** i processi che condividono lo stesso `CODEX_HOME` serializzano le scritture con un lock su file e un compare-and-save. Però *"network requests never hold it"* ([`storage_commit.rs`](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/login/src/auth/storage_commit.rs)). Due processi possono quindi spendere lo stesso refresh token insieme. Il recupero via reload-on-401 aiuta solo se condividono lo stesso file.

## 4. Più Work in parallelo con la stessa credenziale ChatGPT

- **La risposta di OpenAI è no.** La guida CI/CD dice: *"Use one auth.json per runner or per serialized workflow stream. Do not share the same file across concurrent jobs or multiple machines."* Tra le cause di guasto elenca *"another machine or concurrent job rotated the token first"* ([CI/CD auth](https://learn.chatgpt.com/docs/auth/ci-cd-auth)).
- **Cosa succede oggi in Overlord:**
  - `src/main.ts` legge `codex-home/auth.json` e lo passa come `authJson`.
  - `packages/codex/src/runtime.ts` lo scrive nel `CODEX_HOME` del container, solo se manca.
  - Se Codex fa il refresh dentro il container, i token nuovi restano lì e si perdono. Il refresh token sul PVC è già stato speso, quindi da quel momento ogni Work fallisce finché qualcuno non rifà il login.
  - Il rischio è basso finché l'access token è giovane e i Work sono brevi. Diventa certo dopo circa 8 giorni o alla scadenza dell'`exp`.
- **Opzioni con login ChatGPT:**
  1. **Serializzare.** Un solo Work Codex alla volta per credenziale. Il Pod usa il file, poi il controller lo riscrive sul PVC al termine (write-back). È conforme alla guida ma annulla il parallelismo.
  2. **Il controller è l'unico a fare refresh.** Il controller tiene il file canonico sul PVC e lo mantiene fresco con un `codex exec` periodico. Ai Pod dà una copia che non viene riscritta. È fragile: un Work lungo che oltrepassa l'`exp` fa un refresh e brucia il token canonico. Non è documentato da OpenAI. Togliere il `refresh_token` dalla copia è una forma non supportata.
  3. **Un login ChatGPT per slot di concorrenza.** Funziona solo con più account, e quindi più abbonamenti.

## 5. Termini d'uso

- I [Terms of Use](https://openai.com/policies/row-terms-of-use/) (in vigore dal 1° gennaio 2026) dicono *"You may not share your account credentials or make your account available to anyone else"*. Vietano anche di *"automatically or programmatically extract data or Output"* e di *"circumvent any rate limits"*. Per l'uso business e via API rimandano ai Business Terms.
- Codex con piano ChatGPT include però in modo esplicito *"Codex SDK, `codex exec`, and scriptable workflows"* per Plus, Pro, Business ed Enterprise ([pricing](https://learn.chatgpt.com/docs/pricing)). Usare il proprio account per i propri agenti Codex è quindi un uso previsto.
- Resta escluso esporre l'account ad altre persone. Un'istanza Overlord multiutente che gira su un unico ChatGPT personale ricade in *"make your account available to anyone else"*.
- I limiti d'uso sono per piano: finestre di 5 ore e settimanali, condivise tra ChatGPT e Codex. Più Work paralleli consumano la stessa quota.
- Le guide raccomandano la API key per l'automazione: *"The right way to authenticate automation is with an API key"* e *"Great for automation in shared environments like CI"*.

## 6. Alternative senza stato

| Credenziale | Come si passa al Pod | Refresh | Parallelismo | Note |
|---|---|---|---|---|
| API key | env `CODEX_API_KEY` (`codex exec` la legge e ha la precedenza su tutto, [`exec/src/lib.rs`](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/exec/src/lib.rs)), oppure `codex login --with-api-key` | nessuno | sì | fatturata a consumo API. Alcune funzioni cloud non sono disponibili. È la scelta raccomandata da OpenAI |
| Codex access token (`at-…`) | env `CODEX_ACCESS_TOKEN`, oppure `codex login --with-access-token` | nessuno, scade (da 1 a 90 giorni) | non vietato in modo esplicito | **solo ChatGPT Business o Enterprise**, da abilitare da parte dell'owner. Rappresenta il suo creatore. Va ruotato a mano ([access tokens](https://learn.chatgpt.com/docs/enterprise/access-tokens), [`L/auth/personal_access_token.rs`](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/login/src/auth/personal_access_token.rs)) |
| Workload identity (SPIFFE/OIDC) | env `OPENAI_IDENTITY_TOKEN_FILE` e affini ([`L/auth/workload_identity.rs`](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/login/src/auth/workload_identity.rs)) | gestito | probabilmente sì | non verificato sulla documentazione pubblica. Interessante per Kubernetes, dato che il token del ServiceAccount è un OIDC |

## Proposta per Overlord su Kubernetes

1. **Login dalla UI:** tenere `codex login --device-auth`, già presente, con `CODEX_HOME` sul PVC del controller. La UI deve spiegare che il device code va prima abilitato nelle impostazioni ChatGPT.
2. **Login ChatGPT:**
   - al massimo un Work Codex attivo per credenziale ChatGPT;
   - write-back dell'`auth.json` aggiornato dal Pod al PVC a fine Work, con compare-and-swap sul `refresh_token`;
   - keep-alive settimanale fatto dal controller.
   Senza write-back la credenziale si rompe sicuramente entro circa 8 giorni.
3. **Parallelismo:** offrire nella UI, accanto al login ChatGPT, l'inserimento di `CODEX_API_KEY` o `CODEX_ACCESS_TOKEN`, sullo stesso schema di `src/claude-credentials.ts` (`oauth` / `api_key` → env). Queste due credenziali vanno nel Secret per Work come env, senza file e senza refresh.

## Domande aperte

- Quanto dura l'access token ChatGPT (`exp`)? Non è documentato. Determina quanto spesso un Pod fa il refresh da solo.
- Il server di OpenAI concede un periodo di grazia sul riuso del refresh token? Il codice tratta `refresh_token_reused` come un errore definitivo. Si può verificare solo empiricamente.
- `codex login status` o app-server `account/read` fanno il refresh senza consumare quota? Se sì, il keep-alive del controller non costerebbe nulla.
- La workload identity è disponibile fuori da OpenAI? Si può federare con il ServiceAccount di un cluster qualsiasi?
