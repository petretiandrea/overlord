# 0027 One repository per aggregate, one connection, one unit of work

Status: accepted.

## Context

`ExecutionRepository` was one interface for Work, sessions, executions, environments and outbox, implemented by an
inheritance chain of three SQLite classes. Every store opened its own connection to `execution.db`, so a change
spanning two of them could not be atomic.

## Decision

1. **One repository per aggregate**, composed: Work, Session, Inbox, Execution, Outbox and Environment
   (`application/persistence.ts`), beside the plan, requirement, approval, Profile, registry, settings and agent
   stores.
2. **A consumer declares what it uses**: the repositories it needs, narrowed with `Pick` to the methods it calls.
3. **One `SqliteDatabase` per controller.** Every store on `execution.db` is built on it; it migrates the file, and
   only its owner closes it. It implements the `UnitOfWork` port: `transaction` is synchronous and immediate, and a
   nested call is a savepoint.
4. **Rules that span aggregates live in the application**, on the unit of work (`claimExecution`, `stopWork`), not in
   an adapter.

## Consequences

- A retried, started or settled Task changes its plan and its Work (or execution) in one commit, and a requirement
  change commits with the flag on the Tasks that serve it.
- Recording an approval and starting the follow-up turn are still two commits.
- A unit of work must not await anything: it holds the write lock.
- `state.db` (Linear) stays a separate database with its own connection.
