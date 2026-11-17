# Package boundaries

| Package | Responsabilità |
| --- | --- |
| core/domain | Entità, routing e policy pure |
| core/application | Use case, porte, scheduler e lifecycle |
| core/adapters | SQLite, catalogo agenti, workspace Git e cartelle |
| codex | Login, catalogo modelli e AgentRuntime |
| docker | ExecutionBackend |
| ssh | Trasporto verificato e workspace remoto |
| linear | OAuth, firma webhook, inbox e publisher |
| github | Credenziali App e publisher PR |
| src | Composizione, API e configurazione amministrativa |

Dominio e application non importano SDK, filesystem, database o trasporti.
Adapter implementano porte; root collega dipendenze.
