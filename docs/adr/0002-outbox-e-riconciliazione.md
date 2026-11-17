# 0002 Consegna esterna: outbox, idempotenza, riconciliazione

**Contesto.** Una consegna a un provider può riuscire senza che Overlord lo sappia (crash, timeout).
**Scelta.** Ogni scrittura esterna è un record durevole in outbox con lease, chiave di idempotenza e
ricevuta. Se l'esito è incerto non si rinvia automaticamente (`needs_attention`), salvo publisher
idempotenti. `verify()` in sola lettura e `WorkReconciler` stabiliscono se la consegna è avvenuta.
**Conseguenze.** Garanzia at-least-once con duplicati evitati dall'idempotenza; il recupero è
un'azione esplicita dell'operatore (`diagnoseRecovery`), mai un rinvio cieco.
