# Overlord Guide

A single v2 engine for manual and Linear requests. A single Agents catalog and a single Rules page.

| Goal                               | Guide                            |
| ---------------------------------- | -------------------------------- |
| Always start via Compose           | [Docker Compose](../compose.md)  |
| Install on Kubernetes (Helm)       | [Kubernetes](kubernetes.md)      |
| Start Works and follow results      | [Usage](utilizzo.md)             |
| Connect Linear to agents           | [Agents and Rules](trigger.md)   |
| Start Work from other services     | [Webhooks and providers](webhook.md) |
| Understand the components          | [Architecture](architettura.md)  |
| API, Docker/SSH and retention      | [Design v2](design-v2.md)        |

A Work collects requests and results. A Workspace holds the files of that Work.
An Environment runs the agent; stopping it keeps the files. An Agent holds instructions and model;
a rule chooses the agent, files and environment for each Linear event.
