# Overlord

Motore v2 per lavori manuali e Linear, basato su [design](overlord-design-v2.md).
Core esagonale TypeScript, SQLite, scheduler durevole, Codex e ambienti Docker/SSH.

## Avvio

Preparare .env secondo [guida Compose](docs/compose.md):

```sh
docker compose up -d --build
docker compose ps
```

Aprire http://127.0.0.1:3000/ e inserire OVERLORD_API_TOKEN.
Prima preparazione immagine Codex richiede download; avvii successivi la riusano.

Installazione nuova contiene Agente generale, cartella vuota e ambiente Codex.
Nessun repository o regola viene importato o scelto automaticamente.

## Console

- **Lavori**: avvio manuale, richieste Linear, messaggi, risultati e comandi.
- **Agenti**: nomi, istruzioni e modello condivisi da ogni ingresso.
- **Regole**: eventi Linear → agente, file, ambiente e risultato.
- **Repository**: sorgenti Git disponibili per lavori e regole.
- **Workspace**: file durevoli per lavoro.
- **Connessioni**: Codex, Claude Code, GitHub App e Linear.

Stessa issue Linear mantiene Work, file e impostazioni anche con nuove Agent Session.
Regole modificate valgono per nuovi lavori. Richieste senza regola restano visibili
e possono essere rielaborate dopo correzione.

[Guida operativa](docs/guida/README.md) · [Kubernetes](docs/guida/kubernetes.md) · [Architettura e API](docs/guida/design-v2.md) · [Handoff per agente subentrante](HANDOFF.md).

## Verifiche

```sh
npm test
npm run lint
npm run typecheck
```

Provider simulati nei test ordinari.
Fixture Compose: `OVERLORD_V4_COMPOSE_TEST=1 node --import tsx --test test/compose-runtime-v4.test.ts`.
Nessuna chiamata AI o pubblicazione Linear/GitHub durante questi test.
