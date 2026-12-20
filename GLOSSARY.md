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

**Abbinamento workspace↔backend**:
Il provider di workspace che un backend usa, fissato quando il backend viene registrato.

**Readiness check**:
Una singola verifica di ciò che serve perché un agente possa partire, con l'esito e il rimedio.
_Avoid_: spawn check, preflight check
