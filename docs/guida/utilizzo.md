# Usare Overlord

## Avvia task dalla console

In **Attività** seleziona progetto, descrivi lavoro e premi **Invia task**. Specifica risultato atteso e verifiche utili, per esempio: «Correggi timeout nella richiesta HTTP, esegui test e apri pull request».

Scheda task mostra stato, workspace, ambiente, sessione agente, cronologia, risultato ed eventuale errore. **Nuova istruzione** crea run successiva sullo stesso task e workspace. **Ferma turno** interrompe esecuzione agente in corso; **Annulla task** termina task. Scheda **Workspace** mostra checkout, ambiente e task associati. Container può essere sospeso durante inattività e riavviato per follow-up; workspace viene archiviato alla scadenza della retention.

**Azioni agente** mostra comandi, modifiche file, strumenti, ricerche e decisioni sui permessi. Filtri selezionano categoria; fase e ora distinguono avvio, completamento e fallimento. Comandi e output non compaiono in questa vista. **Cronologia** resta dedicata a Run, placement e runtime. Scheda **Workspace** aggrega fino a 200 azioni recenti di conversazione e task collegati.

Agente può modificare file, eseguire comandi e check della recipe. Commit, push e pull request dipendono da richiesta, accesso GitHub App e strumenti presenti nel container Docker: non sono un effetto automatico di ogni task. Verifica sempre risultato e diff prima di unire pull request.

## Linear

### Delega issue per sviluppo

Assegna o delega issue all'agente Overlord in Linear. Overlord apre Agent Session, individua repository e crea task. Se issue non determina un solo repository, rispondi alla richiesta di scelta nella sessione. Per rendere scelta esplicita, inserisci nella descrizione:

```text
repo: org/backend
```

Puoi anche collegare progetto Overlord a team o progetto Linear in **Progetti**. Un riferimento `repo:` esplicito ha priorità; se è errato o ambiguo, Overlord chiede scelta invece di passare silenziosamente a un altro repository. Se GitHub App vede repository non ancora registrato, Overlord può registrarlo con branch predefinito. Progressi, errori e risultato arrivano nella Agent Session. Follow-up nella stessa sessione aggiungono una run al task; segnale **stop** annulla task.

### Menziona Overlord in un progetto

In commento di un **progetto Linear**, menziona Overlord per una domanda o una richiesta. Overlord risponde nello stesso thread. Con mapping esatto tra progetto Linear e progetto Overlord può leggere Workspace Git persistente; turno avviene in container Docker base con checkout montato in sola lettura.

Se richiesta richiede modifiche, comandi, test o pubblicazione, agente può chiedere ambiente di progetto. Overlord applica policy, crea issue e Agent Session, quindi avvia task nel container Docker della recipe. Passaggio richiede mapping repository e progetto Linear associato a un solo team. Senza tali condizioni Overlord risponde nel thread ma non avvia task. Menzioni in commenti di **issue** seguono invece Agent Session nativa: non creano un secondo task tramite notifiche inbox.

### Modello e agente

Label Linear `overlord:provider/*`, `overlord:model/*` e `overlord:effort/*` selezionano provider, modello ed effort per nuova Agent Session. Usa una label per categoria. Ordine: label, recipe, default provider. Label `*/default` ripristina default provider per quella categoria. Modello deve essere disponibile nella configurazione Overlord; effort deve essere supportato dal modello nel runtime. Scelte errate bloccano avvio e producono errore nella sessione. Pagina Integrazioni mostra catalogo Codex host come anteprima; cronologia task mostra selezione verificata nel runtime. Cambiare label dopo creazione task non riconfigura sessione già avviata.

Per task creati dalla pagina Attività, menu Modello ed Effort Codex usa stesso catalogo host. Opzione «Recipe o provider default» conserva configurazione della recipe; «Provider default» la azzera. API `GET /agent/models` espone catalogo; `POST /tasks` accetta `agentSelection: { provider: "codex", model?, effort? }`. Catalogo host non conferma accesso al modello: controllo nel runtime precede il turno.

## Quando qualcosa fallisce

| Sintomo | Controllo |
| --- | --- |
| Nessun task dopo delega Linear | Stato integrazione, installazione app, webhook HTTPS e scelta repository nella Agent Session. |
| Menzione progetto senza accesso repository | Mapping esatto al progetto Linear in **Progetti**. |
| Menzione chiede sviluppo ma non avvia task | Mapping e numero di team associati al progetto Linear: deve essere uno. |
| Ambiente non parte | Docker attivo; immagine, Dockerfile e comandi `setup` della recipe. |
| Codex non parte nel task | Login Codex in **Integrazioni** e `codex` disponibile nell'immagine Docker. |
| Pull request non creata | GitHub App installata sul repository, permessi Contents/Pull requests e `gh` nel container. |

Per errori di task apri **Attività** → task → **Cronologia**. Un errore di avvio Docker resta errore della run: Overlord non passa automaticamente all'host. [Architettura](architettura.md) spiega confini e stato persistente.
