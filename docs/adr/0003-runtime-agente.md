# 0003 Runtime agente come porta

**Contesto.** Servono più agenti (Codex, Claude Code) con gli stessi strumenti e vincoli.
**Scelta.** `AgentRuntime` (start/resume/cancel/validateHandle) è una porta; il contesto fidato e gli
strumenti MCP sono condivisi in `agent-context.ts`. Il runtime si sceglie per agente (`runtime`).
Sessioni riprendibili tramite handle opaco; se invalido si riparte con reidratazione degli input.
**Conseguenze.** Aggiungere un runtime non tocca scheduler né strumenti. L'uso (token, costo) è
restituito nel risultato e salvato per esecuzione.
