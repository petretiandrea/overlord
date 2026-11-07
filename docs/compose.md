# Avvio con Docker Compose

Compose avvia Overlord, un daemon Docker dedicato per workspace e agente, proxy dei tool agente e cloudflared. Overlord e daemon montano `overlord_data` nello stesso percorso `/overlord/data`: i bind mount dei repository, output e credenziali funzionano anche con Docker Desktop su Windows. `docker_data` conserva immagini e container tra riavvii. Non collegare due istanze Overlord allo stesso volume.

`overlord_data` è nuovo al primo avvio: configurazioni GitHub/Linear e progetti della precedente directory locale `.overlord` non vengono caricati automaticamente. Trasferire configurazioni e credenziali selettivamente; non copiare task, workspace o runtime con percorsi Windows nel container Linux. Dopo trasferimento, riavviare Overlord per ricaricare gli adapter.

## Prerequisiti

- Docker Desktop con container Linux e Compose.
- Login Codex già presente sull'host (`~/.codex/auth.json`); eventuale login si esegue una volta con Codex CLI sull'host.
- Tunnel Cloudflare creato nel pannello Zero Trust, con token del tunnel. Configurare Public Hostname verso `http://overlord:3000`. Cloudflared e Overlord condividono la rete Compose `runtime`.

## Configurazione

Copiare `.env.example` in `.env` e impostare:

| Variabile | Valore |
| --- | --- |
| `OVERLORD_API_TOKEN` | Token amministrativo casuale usato da UI/API. |
| `CLOUDFLARE_TUNNEL_TOKEN` | Token del tunnel Cloudflare. |
| `CODEX_AUTH_FILE` | Percorso **assoluto** del file `auth.json` Codex sull'host. Su Windows usare `/` nel percorso e virgolette se contiene spazi, per esempio `"C:/Users/Andrea Petreti/.codex/auth.json"`. Può puntare anche a `.overlord/codex-home/auth.json` esistente. |

`auth.json` viene montato in sola lettura in Overlord e copiato nella home Codex privata nel volume dati. Credenziali e token restano fuori dall'immagine. Se Codex aggiorna il login nel volume, la copia persistente viene riutilizzata; per sostituirla con credenziali nuove dell'host, aggiornare la home Codex nel volume.

```sh
docker compose config --quiet
docker compose up -d --build
docker compose ps
```

Console locale: `http://127.0.0.1:3000/`. URL pubblico: hostname configurato nel tunnel. Inserire URL pubblico nella configurazione Linear/GitHub. Cloudflared risolve `overlord` tramite DNS della rete Compose; dopo modifiche a `compose.yaml`, ricreare anche cloudflared con `docker compose up -d --force-recreate cloudflared`. Per vedere log: `docker compose logs -f overlord cloudflared`.

Overlord usa `DOCKER_HOST=tcp://docker:2376` con certificati client generati da Docker-in-Docker e conservati in `docker_certs`. Porta Docker non viene pubblicata sull'host. I container agente raggiungono tool MCP Overlord tramite `host.docker.internal`, mappato all'indirizzo di Overlord nel network runtime. Daemon Docker dedicato richiede `privileged` per Docker-in-Docker.

Overlord ascolta i tool MCP sulle porte interne `3101` (runtime/GitHub) e `3102` (Linear). `agent-tools-proxy` condivide la rete del daemon Docker e inoltra queste porte a `overlord`; i container agente usano `host.docker.internal` mappato al gateway del daemon. Il proxy risolve `overlord` anche dopo ricreazione del servizio. I lease di Run conservano token e scadenza nel volume e consentono riaggancio finché il container agente rimane disponibile.

`docker compose down` ferma servizi e conserva volumi. `docker compose down -v` cancella database, login Codex persistente, checkout e immagini del daemon dedicato.
