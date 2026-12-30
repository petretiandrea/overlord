# 0035 Every external write passes one policy

**Context.** Agent actions went through the outbox and `ApprovalPolicy`, but approval reminders, status
updates on a tracker's conversation and intake acknowledgements called the provider directly.

**Decision.** Every write the controller makes to a tracker or chat is checked against
`execution.allowedActions`. Every delivery of a Work's write, the agents' tools included, goes through
one check: the policy, then whether the publisher supports the action.

What the platform itself says is said on the Work's own conversation: the caller names the Work and the
update, not the integration or the target. There are two ways to do it:

- **Durable** (`queueToConversation`): an outbox record, as in ADR 0002. Used by approval reminders. The
  idempotency key is derived from the reminder before it, so a restart does not send it again.
- **Short-lived** (`tellConversation`): same authorisation, one attempt with an expiry, no outbox record. Used for
  the plan, the question and the sign of life on a conversation. Plan and question are deduplicated by the
  publisher's durable claim; a status is not kept at all.

`session.*` updates, the session's link to the console included, need the `resource.comment` permission:
they write on the same conversation.
Intake acknowledgements may come before a Work exists, so they check the same allow-list
(`allowsExternalWrite`) without the Work scope.

**Consequences.** Without `resource.comment` nothing is written on a Linear conversation, and the
Slack acknowledgement needs `reply.post` and `slack.write`. A reminder whose
delivery fails is kept in the outbox like any other action (`needs_attention` with a guarded publisher)
instead of being sent again every ten minutes. Git pushes are not covered: they keep their own publish
approval and credential checks.
