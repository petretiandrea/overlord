# Pilota Linear su `outbox-go`

1. Avviare Overlord con directory dati nuova:

   ```sh
   export OVERLORD_DATA_DIR="$PWD/.overlord/data"
   export OVERLORD_API_TOKEN='<token-amministratore>'
   npm run dev
   ```

2. Aprire `http://127.0.0.1:3000/setup` e inserire token amministrativo. Connettere Codex e GitHub. Creare progetto `outbox-go` con repository `https://github.com/petretiandrea/outbox-go.git` e recipe `overlord.yaml` presente nel repository.
3. Esporre porta locale con URL HTTPS pubblico, per esempio `cloudflared tunnel --url http://127.0.0.1:3000 --no-autoupdate`. Nel setup Linear, inserire URL pubblico e creare app Agent. Configurare credenziali app nella pagina, poi premere **Connetti workspace Linear**.
4. Scrivere `repo: outbox-go` nella descrizione issue. Sono accettati anche `repo: petretiandrea/outbox-go` e URL Git. Se repository è installato sulla GitHub App ma non registrato, Overlord crea progetto con branch predefinito e recipe `overlord.yaml`; se recipe manca usa Dev Container predefinito. In alternativa, collegare progetto Overlord a team o progetto Linear nella sezione **Progetti**.
5. Delegare issue ad agente Overlord. Verificare attività iniziale, esecuzione nel Dev Container, risposta finale e URL PR. Provare follow-up e stop.

Progetti, mapping e token OAuth restano in `OVERLORD_DATA_DIR/state.db`. Configurazione app Linear resta in `OVERLORD_DATA_DIR/linear-app.json`. Nessun file YAML amministrativo richiesto; `overlord.yaml` appartiene al repository sviluppato e descrive ambiente Dev Container.
