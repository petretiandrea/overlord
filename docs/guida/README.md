# Overlord Guide

One engine for manual, Linear and other requests. One Agents registry; Teams and Intake rules decide what runs.

| Goal                           | Guide                                |
| ------------------------------ | ------------------------------------ |
| Always start via Compose       | [Docker Compose](../compose.md)      |
| Install on Kubernetes (Helm)   | [Kubernetes](kubernetes.md)          |
| Start Works and follow results | [Usage](utilizzo.md)                 |
| Connect Linear to agents       | [Triggers](trigger.md)               |
| Start Work from other services | [Webhooks and providers](webhook.md) |
| Understand the components      | [Architecture](architettura.md)      |
| API, Docker/SSH and retention  | [Implemented design](design-v2.md)   |

A Work collects requests and results. A Workspace holds the files of that Work.
An Environment runs the agent; stopping it keeps the files. An Agent holds instructions and model;
an Intake rule chooses the Team that handles each event.
