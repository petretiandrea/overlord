# 0011 Rete degli agenti su Kubernetes: internet sì, rete del cluster no

## Contesto

Un `EnvironmentDefinition` dichiara `network: isolated | egress`. In Docker `isolated` è
`--network none` (taglia anche l'endpoint d'esecuzione), `egress` è `bridge` senza filtri. I runtime
Claude e Codex dichiarano `requiresNetwork`, quindi girano solo in `egress`. Su Kubernetes l'unico
filtro portabile è la NetworkPolicy standard: filtra per IP/CIDR e porta, non per nome di dominio
(le allowlist FQDN richiedono estensioni di Cilium o Calico). Un oggetto NetworkPolicy viene accettato
anche se il CNI non lo applica.

## Decisione

1. **`isolated` = nessuna rete**, come in Docker: deny-all di ingress ed egress, niente DNS né
   controller. Un'eventuale modalità "solo controller" sarà un terzo valore, non una ridefinizione.
2. **`egress` = tutta internet**: nessuna allowlist, per non ostacolare gli agenti (Git, API dei
   modelli, npm/pip/Go, qualsiasi altro sito). Si esclude solo la rete interna: `ipBlock 0.0.0.0/0`
   (e `::/0`) con `except` su range privati e link-local (`10.0.0.0/8`, `172.16.0.0/12`,
   `192.168.0.0/16`, `100.64.0.0/10`, `169.254.0.0/16`, `fc00::/7`, `fe80::/10`). La lista è nei
   values e si può svuotare (es. Git self-hosted su IP privato).
3. **Eccezioni esplicite per `egress`**: il Pod del controller sulla sola `OVERLORD_EXECUTION_PORT`
   (ADR 0010) e il DNS (UDP/TCP 53) verso il resolver del cluster, scelto da un selettore
   configurabile (default namespace `kube-system`, label `k8s-app: kube-dns`).
4. **Ingress negato** su tutto il namespace agenti: l'exec passa da API server e kubelet, nessuno
   deve raggiungere un Pod agente via rete.
5. **Lato controller**: una policy di ingress apre la porta d'esecuzione solo al namespace agenti;
   la porta principale (UI, API, webhook) resta libera, perché il namespace dell'Ingress controller
   varia.
6. **Applicazione dichiarata, non rilevata**: `networkPolicy.enabled` nei values, default `false`.
   Con `false` il chart non crea policy, `egress` resta aperto senza filtri come in Docker e
   `isolated` è rifiutato (ADR 0008). Le note del chart chiedono un CNI che applichi le policy.
7. Il backend marca ogni Pod con la sua modalità di rete (label); le policy del chart selezionano
   per label, il backend non crea NetworkPolicy.

## Conseguenze

- Un agente non raggiunge altri servizi del cluster, la porta principale del controller né i
  metadata del cloud (credenziali dei nodi), ma ha internet pieno: l'esfiltrazione verso internet
  resta possibile, come in Docker.
- Con `networkPolicy.enabled: true` su un CNI che ignora le policy, l'isolamento è solo apparente:
  la responsabilità è di chi installa.
- La contract suite su kind verifica che le policy generate blocchino davvero: `isolated` senza
  DNS, `egress` senza rete interna né porta principale, porta d'esecuzione raggiungibile.
