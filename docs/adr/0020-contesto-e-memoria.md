# 0020 Three context layers; memory is untrusted hints

Status: accepted (design v3, section 10).

## Context

Today the prompt is built from a trusted layered context (`trustedAgentContext`) plus a per-turn progress
context (`workProgressContext`); playbooks are administrator procedures; `remember_note` stores notes
learned by agents, per repository, as untrusted suggestions. With several Tasks in parallel, prompts must
stay small and the line between what is trusted and what is learned must stay sharp.

## Decision

1. **Three layers.**
   - **Rules**: `AGENTS.md`-style repository rules, the agent's instructions and the Skills it references.
     Trusted, always applied.
   - **Memory**: notes learned by agents or the owner. Untrusted hints, never instructions.
   - **Work context**: everything belonging to this Work (requirements, plan, Tasks, outcomes, Linear
     data). It lives in the Work's state and never becomes memory.
2. **Minimal context per Task.** A Task receives the rules, its own goal, its linked requirements,
   summaries of the outcomes of the Tasks it depends on, the relevant notes and the Work's inputs (the
   original request and what the owner added later, windowed as in point 5; no results of other runs).
   Anything else is read on demand through a tool. This keeps prompts small with agents in parallel.
3. **Memory scope.** Per repository plus one global set. There is no per-Work or per-Task memory: that is
   the Work context. An agent can only propose a note; notes become visible to future Works. Agents write
   only one-line notes about a repository checked out in their Work: the global set is the owner's.
4. **Curation without ceremony.** A console page to view and delete notes; an optional expiry or an
   "obsolete" mark; a total size cap on injected notes that drops the oldest. No mandatory approval. Notes
   never enter `AGENTS.md` on their own.
5. **No compaction of our own.** Rely on the agent CLIs' compaction and `--resume`. If an agent restarts
   from zero, context is rebuilt from the Work state (plan, Tasks, outcomes). A rebuilt input history that
   is over `contextMaxChars` is windowed, not summarised: the newest input stays whole (even if it alone
   is over the limit), then the original request and the latest turns; older ones are shortened or left
   out, and the prompt and the execution record say so.
6. **No code index.** Agents explore the checkout with their own tools. A semantic index is out of scope
   for this spec.

## Consequences

- Notes are always rendered as untrusted data in the prompt, with their source.
- A Task's prompt size depends on its dependencies' summaries, so Task outcomes must be summarised when
  recorded.
- Prompt assembly per Task is a specified function with tests on what is and is not included.
