---
name: overlord-runtime-request
description: Decide whether current workspace needs a recipe runtime with additional dependencies.
---

# Request a recipe runtime

Every conversation has an isolated writable workspace. A repository may already be checked out at `/workspace`; use `overlord_runtime.list_repositories` and `attach_repository` to add other GitHub App repositories under `/workspace/repositories`. The current runtime supports file changes, commands, authenticated `git push`, and `gh pr`. Answer directly when reading and reasoning suffice.

Actions on the source system use its available tools. They do not require a project runtime or repository mapping.

When work needs dependencies unavailable in the current runtime, call `overlord_runtime.create_runtime` with a concise title and concrete description, then `overlord_runtime.attach_runtime`. Overlord applies policy after this turn and resumes work in the recipe runtime when a project recipe is configured. Continue in the current workspace when it already supports the work. Do not start Docker directly.

If Overlord says runtime is already attached, work in the provided workspace with available tools. Do not return `environmentRequest` or wait for another environment creation tool.

Overlord checks handoff policy. Project recipe selects runtime and prepares dependencies. Do not name or require a specific runtime in request.
