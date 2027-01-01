# 0002 External delivery: outbox, idempotency, reconciliation

**Context.** A delivery to a provider can succeed without Overlord knowing (crash, timeout).
**Decision.** Every external write is a durable outbox record with a lease, an idempotency key and a
receipt. If the outcome is uncertain it is not resent automatically (`needs_attention`), except for
idempotent publishers. Short-lived status updates are the exception
(ADR 0035). A read-only `verify()` and `WorkReconciler` determine whether the delivery
happened.
A publisher that finds its provider rate limiting it, or naming a time to come back, sets that time on the
failure: the retry waits for it. A publisher that cannot tell whether it already wrote does not write.
**Consequences.** At-least-once guarantee, with duplicates avoided by idempotency; recovery is an
explicit operator action (`diagnoseRecovery`), never a blind resend.
