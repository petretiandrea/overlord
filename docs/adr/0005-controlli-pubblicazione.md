# 0005 Controlli di pubblicazione: verifica e approvazione

**Contesto.** Servono garanzie che il codice pubblicato sia stato verificato e, se richiesto, approvato.
**Scelta.** `run_verification` esegue comandi amministrativi e registra l'esito con lo SHA; con
`requireVerification` push e PR gestiti sono negati senza verifica sull'ultimo commit. Con
`requirePlanApproval` anche i token GitHub per `git`/`gh` nativi sono negati finché un umano approva.
**Conseguenze.** Il gate non copre `git push`/`gh pr create` nativi senza l'approvazione del piano, e
l'approvazione governa la pubblicazione, non le modifiche locali nel workspace isolato.
