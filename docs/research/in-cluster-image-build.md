# Build di immagini in-cluster con Pod Security `restricted`

Ricerca per [#6](https://github.com/petretiandrea/overlord/issues/6) (figlio di [#3](https://github.com/petretiandrea/overlord/issues/3)). Data: 2026-12-20.

**Domanda.** Come costruire immagini container dentro un cluster qualunque (incl. GKE Autopilot e OpenShift) rispettando il Pod Security Standard `restricted`, pubblicandole su un registry scrivibile fornito da chi installa, senza DinD?

## Risposta breve

**Nessuno strumento che esegue `RUN` arbitrari (BuildKit, Buildah, Kaniko) passa `restricted` così com'è.** Ognuno viola almeno un controllo: BuildKit rootless vuole seccomp/AppArmor `Unconfined`, Buildah vuole `SETUID`/`SETGID` (e di solito `allowPrivilegeEscalation`), Kaniko vuole girare come root con le capability di default. Passano `restricted` solo:

1. **Nessun `RUN` nel cluster**: immagini pre-costruite fuori dal cluster (CI di Overlord o dell'installatore), oppure **composizione di layer** senza eseguire nulla (`crane append` / go-containerregistry), più toolchain scaricata a runtime in userspace.
2. **Builder fuori dal namespace `restricted`**: un BuildKit remoto (altro namespace con PSS più permissivo scelto consapevolmente dall'admin, o un servizio esterno) a cui Overlord parla come client.

Raccomandazione per lo spec: il backend Kubernetes **non deve dipendere** da un build in-cluster per funzionare. Modello a livelli: (a) default = immagini pre-costruite + toolchain preset a runtime, (b) opzionale = `ImageBuilder` pluggabile verso un BuildKit remoto, (c) il `blueprint.initialize` arbitrario (oggi `RUN sh -c …` come root) è disponibile solo quando c'è un builder configurato.

## Cosa richiede `restricted`

Dal [Pod Security Standards](https://kubernetes.io/docs/concepts/security/pod-security-standards/) ([sorgente](https://github.com/kubernetes/website/blob/main/content/en/docs/concepts/security/pod-security-standards.md)):

- `runAsNonRoot: true`, `runAsUser` ≠ 0;
- `allowPrivilegeEscalation: false`;
- `capabilities.drop` include `ALL`; `add` solo `NET_BIND_SERVICE`;
- seccomp esplicito `RuntimeDefault` o `Localhost` ("Both the Unconfined profile and the absence of a profile are prohibited");
- (eredità da Baseline) AppArmor non `Unconfined`, `procMount` `Default`, niente host namespace, niente `privileged`;
- volumi solo `configMap`, `csi`, `downwardAPI`, `emptyDir`, `ephemeral`, `persistentVolumeClaim`, `projected`, `secret`.

**User namespaces (`hostUsers: false`)** — GA in Kubernetes 1.36 ([docs](https://kubernetes.io/docs/concepts/workloads/pods/user-namespaces/)). Con un pod in user namespace, PSA **non controlla più `runAsNonRoot`/`runAsUser`** (anche sotto `restricted`), ma **seccomp, capability, `allowPrivilegeEscalation` e `procMount` restano vincolanti** sotto `restricted` ([sezione "Integration with Pod security admission checks"](https://github.com/kubernetes/website/blob/main/content/en/docs/concepts/workloads/pods/user-namespaces.md)). Requisiti: Linux ≥ 6.3 (idmap su tmpfs), containerd ≥ 2.0 o CRI-O ≥ 1.25, runc ≥ 1.2 / crun ≥ 1.9; niente NFS. Quindi `hostUsers: false` permette UID 0 ma **senza capability**: non basta da solo a far funzionare un builder.

## Confronto

| Opzione | Passa `restricted`? | Cosa viola | Auth registry | Cache | Maturità |
|---|---|---|---|---|---|
| BuildKit rootless | No (nemmeno Baseline) | seccomp + AppArmor `Unconfined` | `DOCKER_CONFIG` (`config.json`) | `--export-cache/--import-cache type=registry` | Alta, attivo |
| Buildah rootless | No | `SETUID`/`SETGID`, spesso `allowPrivilegeEscalation: true` | `--authfile` / `REGISTRY_AUTH_FILE`, fallback `~/.docker/config.json` | `--layers --cache-to/--cache-from` (repo) | Alta, attivo |
| Kaniko (fork) | No | gira come root con capability Baseline | `/kaniko/.docker/config.json` | `--cache=true --cache-repo` | Upstream archiviato; fork solo manutenzione |
| Composizione layer (`crane append`) | Sì | — | keychain Docker / `config.json` | layer content-addressed sul registry | Alta (go-containerregistry), ma niente `RUN` |
| Nessun build (pre-costruite + toolchain a runtime) | Sì | — | solo pull (imagePullSecrets) | cache toolchain su PVC/emptyDir | — |
| BuildKit remoto (fuori namespace) | Sì per i pod di Overlord | il builder vive altrove | lato builder | registry cache | Alta |

### BuildKit rootless

- [docs/rootless.md](https://github.com/moby/buildkit/blob/master/docs/rootless.md): serve seccomp `Unconfined` "for allowing several syscalls such as `unshare` … and `mount`" e AppArmor `Unconfined` "for allowing mounting filesystems"; su Kubernetes serve `--oci-worker-no-process-sandbox`, "discouraged" (i passi di build possono vedere/terminare altri processi nel container del daemon). L'alternativa `procMount: Unmasked` dipende da `hostUsers: false` ed è comunque vietata da `restricted`.
- Manifest ufficiale [job.rootless.yaml](https://github.com/moby/buildkit/blob/master/examples/kubernetes/job.rootless.yaml): `seccompProfile: Unconfined`, `appArmorProfile: Unconfined`, `runAsUser: 1000`, emptyDir su `/home/user/.local/share/buildkit` (necessario su Container-Optimized OS). Push con `--output type=image,name=…,push=true` e `config.json` montato.
- Richiede `user.max_user_namespaces` > 0 sul nodo (su Ubuntu 24.04+ anche `kernel.apparmor_restrict_unprivileged_userns=0`): non controllabile da un chart Helm.
- CERN nota che BuildKit rootless **non** funziona dentro `hostUsers: false` (rootlesskit deve creare le proprie mappature); con user namespace si usa BuildKit rootful + `privileged: true` "in a user namespace" — vietato da `restricted` ([CERN](https://kubernetes.web.cern.ch/blog/2025/06/19/rootless-container-builds-on-kubernetes/)).
- **GKE Autopilot**: privileged bloccato; seccomp `Unconfined` consentito per workload ([Autopilot security](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/autopilot-security)). Un test di terzi su GKE 1.35 riporta BuildKit daemonless funzionante con seccomp+AppArmor `Unconfined` e `--oci-worker-no-process-sandbox` ([CivicActions bake-off](https://github.com/CivicActions/image-builder-bake-off), fonte secondaria). Funziona quindi solo in un namespace non `restricted`.
- **OpenShift**: serve una SCC custom che permetta `Unconfined`; `restricted-v2`/`-v3` non lo permettono.

### Buildah rootless

- Tutorial ufficiale OpenShift ([05-openshift-rootless-build.md](https://github.com/containers/buildah/blob/main/docs/tutorials/05-openshift-rootless-build.md)): richiede la SCC `anyuid` per avere `SETUID`/`SETGID`, "required to execute commands with different user ids as an image is built"; `BUILDAH_ISOLATION=chroot`; storage overlay su emptyDir.
- Nested container su OpenShift con user namespace ([Red Hat Developer](https://developers.redhat.com/articles/2024/12/02/enable-nested-containers-openshift-dev-spaces-user-namespaces)): SCC con `allowPrivilegeEscalation: true`, `allowedCapabilities: SETUID, SETGID`, `hostUsers: false`, `procMount: Unmasked`, `/dev/fuse`, `newuidmap`/`newgidmap` con file capability. OpenShift ≥ 4.20 ha le SCC `restricted-v3` (impone `hostUsers: false`) e `nested-container` (SELinux `container_engine_t`, per motori di container nei pod) ([OCP 4.21 SCC](https://docs.redhat.com/en/documentation/openshift_container_platform/4.21/html/authentication_and_authorization/managing-pod-security-policies), [OKD user namespaces](https://docs.okd.io/4.20/nodes/pods/nodes-pods-user-namespaces.html)). Buildah è l'opzione più "nativa" su OpenShift, ma non è PSS `restricted`.
- Su Kubernetes vanilla con `hostUsers: false`, CERN la fa girare come UID 1000 con overlay su emptyDir ([CERN](https://kubernetes.web.cern.ch/blog/2025/06/19/rootless-container-builds-on-kubernetes/)); il post non tratta seccomp/capability, quindi la conformità `restricted` non è dimostrata.
- Auth e cache da [buildah-build(1)](https://github.com/containers/buildah/blob/main/docs/buildah-build.1.md): `--authfile`/`REGISTRY_AUTH_FILE`; `--cache-to`/`--cache-from` su repository remoto, solo con `--layers`.

### Kaniko

- Upstream `GoogleContainerTools/kaniko` **archiviato il 3 giugno 2025**, "no longer developed or maintained" ([repo](https://github.com/GoogleContainerTools/kaniko)); le immagini `gcr.io/kaniko-project/*` non sono più aggiornate.
- Fork [chainguard-forks/kaniko](https://github.com/chainguard-forks/kaniko): solo patch di sicurezza e dipendenze, "No major feature work is planned", **nessuna immagine pubblica** (solo clienti Chainguard o build in proprio). Fork comunitario alternativo: [osscontainertools/kaniko](https://github.com/osscontainertools/kaniko) (immagini `martizih/kaniko`).
- Non crea container annidati, quindi non serve seccomp/AppArmor `Unconfined` né privileged; ma estrae il filesystem nella propria root e gira come root. Il README: si può evitare root solo con base minimale e nessun `RUN` come root, e "kaniko by itself **does not** make it safe to run untrusted builds". Supportato solo dentro l'immagine ufficiale.
- Compatibilità: Baseline sì, `restricted` no (root + capability). Con `hostUsers: false` l'UID 0 sarebbe ammesso, ma `drop: ALL` toglie `CHOWN`/`SETUID`/`DAC_OVERRIDE` che servono a `RUN apt-get …`: non verificato, probabilmente fallisce.
- Auth: `config.json` in `/kaniko/.docker/`; cache: `--cache=true --cache-repo=<registry>`.
- GKE Autopilot: funziona senza modifiche al securityContext (fonte secondaria [CivicActions](https://github.com/CivicActions/image-builder-bake-off)); attenzione al limite di storage effimero, usare volumi effimeri generici.

### Composizione di layer senza `RUN`

- [`crane append`](https://github.com/google/go-containerregistry/blob/main/cmd/crane/doc/crane_append.md) "pushes an image based on an (optional) base image, with appended layers containing the contents of the provided tarballs". È pura manipolazione OCI via API del registry: nessun daemon, nessun namespace, gira come non-root con `restricted`. La libreria go-containerregistry fa lo stesso da codice.
- Adatta ai preset di toolchain di Overlord (`src/toolchain.ts`: Go, Node…): si scarica il tarball ufficiale della toolchain, lo si impacchetta come layer e si fa l'append sulla base. Non copre `blueprint.initialize` arbitrario (`apt-get install`, script).

### Nessun build in-cluster

- Immagini base pre-costruite (pubblicate da Overlord o dall'installatore nella sua CI) contenenti git, gh, node, CLI dell'agente; la toolchain dei preset installata a runtime in una directory scrivibile dall'utente non-root (es. `/cache/toolchains` su PVC), come già fa la cache dei package manager in `blueprint.ts`.
- Pro: passa `restricted` ovunque, zero requisiti sui nodi. Contro: niente `apt-get` arbitrario (serve root), avvio più lento senza cache, l'admin deve costruire le proprie immagini custom fuori dal cluster.

## Impatto su Overlord

- Oggi `prepareImage` (`packages/docker/src/execution-backend.ts`) fa `docker build -` con il Dockerfile di `blueprintDockerfile` (`FROM base`, `USER root`, `RUN` per ogni passo di `initialize`). Questo modello (passi `RUN` arbitrari come root) **non ha un equivalente `restricted`**.
- Proposta per lo spec: estrarre un'interfaccia `ImageBuilder` dal backend con implementazioni `none` (solo immagini pre-costruite + toolchain a runtime), `layers` (crane/go-containerregistry, solo preset) e `buildkit-remote` (client `buildctl` verso un `buildkitd` con mTLS indicato dall'admin; il builder può stare in un namespace con PSS `baseline`/`privileged` o fuori cluster). Il tag content-addressed attuale (`blueprintTag`) si mappa direttamente su `<registry>/overlord-blueprint:<hash>`; il controllo "esiste già" diventa un HEAD sul registry al posto di `docker image inspect`.
- Se `blueprint.initialize` non è vuoto e non c'è un builder configurato: errore di configurazione esplicito, non fallback silenzioso.

## Domande aperte

1. Overlord pubblica immagini base ufficiali (multi-arch) su un registry pubblico, o le costruisce l'installatore? Serve per il default `none`.
2. È accettabile che il chart crei un **secondo namespace** opzionale con PSS `baseline` per un `buildkitd` (o un Job Kaniko), separato dai pod agente `restricted`? Va contro "restricted ovunque" ma resta opt-in.
3. Kaniko (fork) con `hostUsers: false` + `restricted` funziona per Dockerfile con `RUN` come root? Non documentato: richiede uno spike su containerd 2.x / kernel ≥ 6.3.
4. GKE Autopilot supporta `hostUsers: false`? La pagina di sicurezza Autopilot non ne parla.
5. Distribuire/installare la toolchain a runtime: tarball ufficiali scaricati dall'agente, o layer composti con `crane` e pushati sul registry dell'installatore (più veloce, richiede push)?
