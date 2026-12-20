# 0008 Backend Kubernetes: un Pod nudo per ambiente, exec senza riaggancio

## Contesto

Il backend Kubernetes deve implementare `ExecutionBackend` senza cambiare il core. Le alternative
per un `EnvironmentInstance` erano Pod, Job e StatefulSet. La research sull'exec (`setsid` + file per
comando, streaming con `tail`) lasciava aperta una domanda: la porta `exec`, una sola Promise, deve
diventare start/attach per riagganciare un'esecuzione dopo un restart del controller?

## Decisione

1. **Un Pod nudo per ambiente**: `restartPolicy: Never`, nome deterministico (hash di owner e
   `instanceId`) per una `create` idempotente, nessun ownerReference. Il riprovvisionamento lo decide
   il core, mai un controller Kubernetes.
2. **Scadenza** = `activeDeadlineSeconds` da `expiresAt`, più lo stesso `sleep` fino alla scadenza
   usato da Docker.
3. **Proprietà**: label `overlord.io/owner` e `overlord.io/instance` (hash) per i selettori; il JSON
   dell'istanza sta in un'annotation. Stessi controlli di proprietà del backend Docker.
4. **Pending dentro `provision`**: aspetta il Pod Ready. Errori di immagine o di configurazione
   falliscono subito; `Unschedulable` aspetta fino a un timeout configurabile. `inspect` riporta
   `ready`, `terminating`, `unhealthy` (Pending, Failed, Succeeded) o `terminated` (Pod assente).
5. **`exec` invariato**. Il riaggancio dello stream vale solo all'interno dello stesso processo del
   controller. Il cancel uccide il process group; il Pod si distrugge solo se il kill fallisce.

## Conseguenze

- Dopo un restart del controller l'esecuzione in corso fallisce ("outcome uncertain"), come con
  Docker. Il rilascio passa dal drain (hook `pre-upgrade`), non dal riaggancio.
- Il Secret del Work nasce prima del Pod e riceve poi un ownerReference verso il Pod. `listManaged`
  elenca i Pod e spazza i Secret orfani; i PVC dei Work non ci entrano mai.
- `blueprint.cache` diventa un `emptyDir` per ambiente: la cache non è condivisa tra ambienti.
- `isolated` è accettato solo con le NetworkPolicy abilitate nel chart; `--pids-limit` non ha
  equivalente per Pod.
