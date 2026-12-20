# Overlord

Software factory personale: riceve lavoro da tracker e chat e lo fa eseguire ad agenti in ambienti isolati.

## Esecuzione

**Backend di esecuzione**:
Il sistema che ospita gli ambienti dei Work (Docker locale, Docker via SSH, Kubernetes), identificato da una chiave.
_Avoid_: runtime, worker

**Capability del backend**:
Ciò che un backend dichiara di saper fare; il controller decide in base a essa, mai in base alla chiave del backend.

**Blueprint**:
La ricetta da cui si ottiene l'immagine di un ambiente: immagine di base, installazione, setup, verifica.
_Avoid_: Dockerfile

**Immagine agente**:
L'immagine ufficiale pubblicata con ogni versione di Overlord, con gli strumenti che usano gli agenti; base predefinita di ogni ambiente.
_Avoid_: immagine bundled, base image

**Variante toolchain**:
Un'immagine agente con una combinazione fissa di toolchain già installate, scelta dal rilevamento della toolchain al posto di installarla nell'ambiente.
_Avoid_: preset (sono i passi di installazione, non l'immagine)

**Abbinamento workspace↔backend**:
Il provider di workspace che un backend usa, fissato quando il backend viene registrato.

**Endpoint d'esecuzione**:
La superficie del controller che un agente chiama durante un'esecuzione (strumenti, Linear, credenziali GitHub), autorizzata dal token d'esecuzione.
_Avoid_: tools URL, API strumenti

**Token d'esecuzione**:
La credenziale che il controller rilascia a una singola esecuzione per usare l'endpoint d'esecuzione; vale finché l'esecuzione è attiva.
_Avoid_: token del Work, repository tools token

**Rete isolata** (`isolated`):
Un ambiente senza alcuna rete: né internet, né il controller, né DNS. Nessun agente può usarla, perché ogni agente chiede `egress`.
_Avoid_: rete solo-controller

**Rete in uscita** (`egress`):
Un ambiente con accesso a internet e all'endpoint d'esecuzione del controller; la rete interna dell'installazione può restare esclusa.
_Avoid_: rete aperta, bridge

**Readiness check**:
Una singola verifica di ciò che serve perché un agente possa partire, con l'esito e il rimedio.
_Avoid_: spawn check, preflight check

## Credenziali

**Login dell'agente**:
La credenziale con cui un agente si autentica presso il proprio fornitore: login ChatGPT per Codex, token OAuth per Claude. Uno solo per agente.
_Avoid_: API key, access token

**Lease del login Codex**:
Il diritto esclusivo, per una sola esecuzione Codex alla volta, di usare e rinnovare il login ChatGPT.
_Avoid_: lock, mutex
