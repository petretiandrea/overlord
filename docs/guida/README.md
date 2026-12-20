# Guida a Overlord

Unico motore v2 per richieste manuali e Linear. Unico catalogo Agenti e unica pagina Regole.

| Obiettivo                          | Guida                            |
| ---------------------------------- | -------------------------------- |
| Avvio sempre via Compose           | [Docker Compose](../compose.md)  |
| Installare su Kubernetes (Helm)    | [Kubernetes](kubernetes.md)      |
| Avviare lavori e seguire risultati | [Utilizzo](utilizzo.md)          |
| Collegare Linear agli agenti       | [Agenti e Regole](trigger.md)    |
| Avviare Work da altri servizi      | [Webhook e provider](webhook.md) |
| Comprendere componenti             | [Architettura](architettura.md)  |
| API, Docker/SSH e retention        | [Design v2](design-v2.md)        |

Work raccoglie richieste e risultati. Workspace conserva file di quel Work.
Ambiente esegue agente; spegnerlo conserva file. Agente contiene istruzioni e modello;
regola sceglie agente, file e ambiente per evento Linear.
