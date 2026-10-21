# Pilota Linear su `outbox-go`

Il pilota usa configurazione GitHub esistente, repository `outbox-go` e porta locale 3001. File con credenziali restano sotto `.overlord/`, ignorata da Git.

1. Creare app OAuth in Linear Settings → API → OAuth Applications. Abilitare Agent, delega e `Agent session events`. Impostare callback `https://HOST/linear/callback` e webhook `https://HOST/linear/webhook`. Selezionare scope `read`, `write`, `app:assignable`, `app:mentionable`; copiare Client ID, Client Secret e Webhook signing secret.
2. Per pilota locale, esporre porta 3001 con Cloudflare Quick Tunnel:

   ```sh
   cloudflared tunnel --url http://127.0.0.1:3001 --no-autoupdate
   ```

   Usare hostname `https://...trycloudflare.com` stampato dal comando per callback e webhook. Tenere tunnel acceso. Hostname cambia se tunnel viene riavviato: aggiornare app Linear e `LINEAR_REDIRECT_URI`. Per uso stabile, usare tunnel con hostname riservato.
3. Preparare file locali:

   ```sh
   cp .overlord/pilot/linear.env.example .overlord/pilot/linear.env
   cp .overlord/pilot/linear.yaml.example .overlord/pilot/linear.yaml
   chmod 600 .overlord/pilot/linear.env
   ```

   Riempire `linear.env` con valori app e callback. Sostituire `YOUR_LINEAR_TEAM_ID` in `linear.yaml` con ID team Linear da usare per issue senza progetto Linear specifico. Per collegare solo progetto Linear, usare `linearProjectId` al posto di `teamId`.
4. Avviare `sh .overlord/pilot/start-linear.sh`. Script verifica configurazione Linear e riusa directory credenziali del pilota. Login Codex/GitHub si può completare da `http://127.0.0.1:3001/setup`.
5. Aprire `http://127.0.0.1:3001/setup`, inserire token amministrativo da `.overlord/pilot/api-token`, poi premere **Installa app**. In alternativa, aprire URL restituito da `GET /linear/install`:

   ```sh
   curl -i -H "Authorization: Bearer $(cat .overlord/pilot/api-token)" http://127.0.0.1:3001/linear/install
   ```

   Copiare `Location` nel browser, autorizzare app come admin workspace Linear. Callback salva token OAuth in `.overlord/pilot/github-data/state.db`.
6. Delegare issue del team configurato ad agente Overlord. Verificare `thought` iniziale, esecuzione Codex nel Dev Container, risposta finale e URL PR draft nella sessione Linear. Provare follow-up e segnale stop su seconda issue.

Se callback fallisce, controllare corrispondenza esatta `LINEAR_REDIRECT_URI` e URL configurato nell'app. Se webhook non arriva, controllare URL HTTPS, sottoscrizione `Agent session events` e signing secret. `linear.yaml` richiede ID Linear, non slug o nome visibile.
