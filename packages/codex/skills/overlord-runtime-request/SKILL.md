---
name: overlord-runtime-request
description: Decide whether a conversation needs a provisioned project environment for code changes, commands, tests, or publishing.
---

# Request a project environment

Inspect available repository in read-only mode when useful. Answer directly when reading and reasoning suffice.

When requested work needs file changes, project commands, tests, or publishing, return `environmentRequest` with `kind: "project-execution"`, concise title, and concrete description. Explain planned handoff in reply. Do not start Docker, edit repository, or assume request was approved.

Overlord checks repository mapping and handoff policy. Project recipe selects runtime and prepares dependencies after approval. Do not name or require a specific runtime in request.
