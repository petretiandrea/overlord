# Primi passi

## 1. Prepara host e repository

Installa Node.js 22 o successivo, Docker e Git. Avvia Docker prima di Overlord. Installa Codex CLI sull'host: serve per login e catalogo dei modelli. Se usi un Dev Container personalizzato, installa al suo interno Codex CLI, Git e, per creare pull request GitHub, `gh`.

Nel repository che Overlord dovrà sviluppare, aggiungi `overlord.yaml` e una configurazione Dev Container. Esempio minimo per un progetto Node:

```yaml
# overlord.yaml
version: 1
environment:
  type: devcontainer
  config: .devcontainer/devcontainer.json
agent:
  type: codex
checks:
  - npm test
limits:
  timeoutMinutes: 90
  retainWorkspaceHours: 48
```

```json
{
  "name": "project",
  "build": { "dockerfile": "Dockerfile" },
  "postCreateCommand": "npm ci"
}
```

```dockerfile
# .devcontainer/Dockerfile
FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git gh ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g @openai/codex@0.164.0
```

Adatta immagine, dipendenze e check al progetto. Per ambienti riproducibili, fissa versioni degli strumenti nel Dockerfile. Se `overlord.yaml` manca o non è valido, Overlord usa una recipe predefinita con Dev Container Node e senza check; non prepara automaticamente le dipendenze del progetto. Se la configurazione Dev Container esiste ma non parte, la run fallisce.

## 2. Avvia Overlord

Dal repository di Overlord:

```sh
npm ci
export OVERLORD_API_TOKEN='<token-amministratore>'
npm run dev
```

Su PowerShell imposta token con `$env:OVERLORD_API_TOKEN = '<token-amministratore>'`. Per avvio con build pronta usa `npm run build` seguito da `npm start`; configura un servizio per riavvio automatico e un proxy HTTPS se esponi Overlord in rete.

Apri `http://127.0.0.1:3000/` e inserisci token amministrativo. La console conserva token nella sola scheda aperta. Per cambiare porta o indirizzo usa `PORT` e `HOST`; per scegliere directory dati usa `OVERLORD_DATA_DIR` (predefinita: `.overlord`). Per un servizio pubblico, usa HTTPS e proteggi console e API amministrative.

## 3. Collega Codex e GitHub

In **Integrazioni**, premi **Genera codice Codex**, apri pagina indicata e completa login con codice mostrato. Login è condiviso tra task e conversazioni.

Per repository GitHub privati e pull request, crea o configura GitHub App nella stessa pagina, installala sui repository scelti e usa **Verifica accesso repository**. L'App deve poter leggere e scrivere contenuti e pull request. Senza accesso GitHub App, clone o pubblicazione su repository privato può fallire.

## 4. Registra progetto

In **Progetti** → **Nuovo progetto**, inserisci:

| Campo | Esempio |
| --- | --- |
| ID Overlord | `backend` |
| Repository Git | `https://github.com/org/backend.git` |
| Branch base | `main` |
| Recipe nel repository | `overlord.yaml` |
| Run simultanei | `1` |

Salva, poi apri **Attività** per inviare prima richiesta. Puoi collegare progetto a team o progetto Linear nella stessa schermata dopo avere connesso Linear.

## 5. Collega Linear, se lo usi

Rendi Overlord raggiungibile da URL HTTPS pubblico. In **Integrazioni**, inserisci URL e premi **Crea app Agent**. In Linear completa creazione, copia Client ID, Client secret e Webhook signing secret nei campi Overlord, poi premi **Salva app Linear** e **Connetti workspace**. Installa app nel workspace Linear.

Per menzioni nei commenti di progetto, abilita anche notifiche inbox `AppUserNotification` nell'app Linear. Collega progetto Overlord al progetto Linear in **Progetti**. [Uso con Linear](utilizzo.md#linear) descrive differenza tra delega issue e menzione.

## Prima verifica

Apri **Attività**, scegli progetto, scrivi richiesta circoscritta e premi **Invia task**. Controlla cronologia: creazione workspace → avvio ambiente → esecuzione → risultato. Prima run può richiedere tempo per scaricare o costruire immagine Docker.
