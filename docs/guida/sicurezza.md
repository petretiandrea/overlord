# Isolamento e sicurezza

Stato verificato leggendo `packages/docker/src/execution-backend.ts` e la configurazione.

## Cosa c'è

- **Contenitore Docker per esecuzione**: filesystem root in sola lettura, `--cap-drop ALL`,
  `no-new-privileges`, utente non root, `--pids-limit 256`, `/tmp` in tmpfs da 256 MiB,
  CPU e memoria per definizione di ambiente (validate), solo il workspace montato in `/workspace`.
- **Rete**: `none` di default. `egress` richiede `execution.allowNetworkEgress` ed è tutto o niente
  (rete `bridge`): non c'è una lista di destinazioni consentite.
- **Segreti**: restano nel controller, token a vita breve via broker, output redatto
  ([ADR 0004](../adr/0004-segreti.md)).
- **Pubblicazione**: verifica obbligatoria e approvazione del piano opzionali
  ([ADR 0005](../adr/0005-controlli-pubblicazione.md)).
- **Ingressi esterni**: webhook GitHub e Slack firmati (HMAC, finestra temporale per Slack); i canali
  accettano solo utenti elencati.

## Cosa manca (non fatto)

- **Egress controllato**: nessuna allowlist di host; chi abilita la rete la apre per intero.
- **Limiti di disco e I/O** oltre a CPU, memoria e processi; nessun profilo seccomp personalizzato.
- **Repository non fidati**: non c'è una modalità dedicata con limiti più stretti per repository.
- **Windows**: nessun hardening delle ACL sui file di stato in `OVERLORD_DATA_DIR`; il controller
  è pensato per girare in Docker su Linux.
- Il gate di verifica non copre `git push`/`gh pr create` nativi senza approvazione del piano.
