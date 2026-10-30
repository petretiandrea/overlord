# Architettura

## Vista generale

```mermaid
flowchart LR
    U[Console] --> API[Overlord API]
    L[Linear] --> API
    API --> DB[(Stato SQLite)]
    API --> C[Computer conversazionale]
    API --> W[Workspace Git]
    W --> D[Dev Container progetto]
    D --> A[Codex o agente ACP]
    API --> G[GitHub App]
    API --> L
```

Overlord controlla ingressi, routing, stato e ciclo di vita. Linear fornisce richieste e riceve aggiornamenti; GitHub App fornisce accesso ai repository autorizzati. Stato di progetti, task, run, workspace e consegne Linear vive nella directory dati di Overlord. Riavvio del server conserva stato persistito.

## Due ambienti con scopi diversi

| | Computer conversazionale | Dev Container del progetto |
| --- | --- | --- |
| Avvio | Per turno di conversazione | Per task di sviluppo |
| Repository | Clone temporaneo in sola lettura, se disponibile | Workspace Git modificabile |
| Strumenti | Codex e Git in immagine leggera | Dipendenze e strumenti definiti dal repository |
| Stato conservato | Thread e home Codex | Checkout, runtime e sessione del task fino a retention |
| Uso | Rispondere, leggere, decidere se chiedere ambiente | Modificare, testare, fare commit e pubblicare |

Overlord avvia computer conversazionale come container Docker effimero. Monta repository in sola lettura; non monta socket Docker. Home Codex persistente consente login e ripresa del thread. Computer dispone di rete per chiamare modello; policy egress per dominio e audit delle singole azioni non sono ancora disponibili. Agente può formulare richiesta strutturata di ambiente, ma decisione e avvio appartengono a Overlord.

Dev Container usa configurazione del progetto. `overlord.yaml` indica ambiente, agente, check e limiti; `devcontainer.json` prepara immagine, dipendenze e comandi di inizializzazione. Agente lavora sul checkout del workspace dentro container. Overlord può sospendere container inattivo e riusarlo per follow-up; poi rimuove risorse secondo retention. Repository con configurazione Dev Container non fidata possono chiedere mount o comandi host: registra solo repository amministrati da persone fidate.

## Ciclo di un task

1. Ingresso console o Agent Session Linear identifica progetto e richiesta.
2. Overlord crea task, assegna workspace Git e salva run.
3. Recipe del repository seleziona ambiente; Overlord avvia o riprende Dev Container.
4. Agente esegue richiesta, poi Overlord lancia check configurati.
5. Eventi e risultato finiscono in cronologia; adapter Linear pubblica aggiornamenti nella sessione.
6. Follow-up usa workspace esistente. Dopo retention, Overlord archivia checkout e runtime.

Task, run, workspace e sessione agente sono entità distinte: più run possono usare stesso workspace; task dello stesso issue Linear possono condividere checkout e sono serializzati. Il contenitore contiene ambiente, mentre Overlord conserva routing, stato e policy.

## Ciclo di una menzione su progetto Linear

1. Webhook verificato viene salvato prima della risposta HTTP; retry non duplica turno.
2. Overlord recupera mapping progetto Linear → repository, se presente.
3. Codex risponde nel computer conversazionale, con lettura del clone quando consentita.
4. Se serve sviluppo, Codex chiede ambiente. Overlord verifica mapping e possibilità di handoff.
5. Se autorizzato, Overlord crea issue e Agent Session; evento successivo avvia task nel Dev Container.

Webhook, conversazione e task non sono la stessa esecuzione. Questo consente risposta immediata a domande sul progetto senza preparare dipendenze, e ambiente riproducibile quando serve intervenire sul codice.
