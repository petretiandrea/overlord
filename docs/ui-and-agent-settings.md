# Console React e configurazione agente

La console è un client React servito da Express. Le pagine stanno sotto `/app/`; le API esistenti mantengono i propri URL e richiedono `Authorization: Bearer <OVERLORD_API_TOKEN>`. `/`, `/dashboard` e `/setup` aprono la console. Il token resta in `sessionStorage` della scheda.

| Pagina | Scopo |
| --- | --- |
| Attività | Crea task, invia follow-up, ferma run, legge eventi e risultati. |
| Workspace | Mostra relazione progetto → issue → worktree → container → task. |
| Progetti | Registra repository, branch, recipe e mapping opzionale a Linear. |
| Integrazioni | Login Codex, GitHub App, Linear Agent e label dei modelli. |
| Agente | Gestisce skill globali e server MCP globali per Codex. |

## Skill

- **Globali:** la pagina Agente scrive `SKILL.md` in `OVERLORD_DATA_DIR/skills/<nome>/`. Overlord monta questa directory nei container e sincronizza le skill nella home di Codex per i turni base. Le skill appartengono a Overlord; ogni adapter agente decide come renderle disponibili. La UI modifica e rimuove soltanto le skill che ha creato (contrassegnate da `.overlord-managed`).
- **Del repository:** aggiungi `.agents/skills/<nome>/SKILL.md` al repository. Codex le scopre nel worktree; Overlord conserva il file nel progetto senza copiarlo nella home globale.

Ogni skill contiene un nome, una descrizione che indica quando usarla e istruzioni Markdown. La UI genera il frontmatter di `SKILL.md`. La disponibilità di una skill non obbliga Codex a usarla in ogni task.

Codex documenta i percorsi nativi delle skill nella [guida Build skills](https://learn.chatgpt.com/docs/build-skills).

## MCP

La pagina Agente usa `codex mcp add/list/remove` con la home Codex condivisa. I server globali sono caricati da Codex nei container. Per un server **stdio**, comando e dipendenze devono essere installati nel Dev Container del progetto. Per un server **HTTP**, usa un URL raggiungibile dal container. La UI accetta HTTPS oppure loopback HTTP per sviluppo locale; un `localhost` del container non punta all’host.

Codex supporta anche configurazione per repository in `.codex/config.toml`; consulta la [guida MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) per opzioni avanzate e OAuth.

Il server `overlord_linear` è separato: Overlord lo aggiunge soltanto ai task Linear, con credenziale temporanea per il task. La UI non registra segreti MCP. Per server che richiedono credenziali, configura Codex nella home condivisa e passa le variabili d’ambiente attraverso la configurazione del Dev Container. Evita di mettere segreti in `overlord.yaml` o nel repository.

## Confronto con Cyrus

Cyrus distribuisce skill gestite e skill del repository nel layout nativo di Codex ([CodexSkillStager](https://github.com/cyrusagents/cyrus/blob/b71e70f0/packages/codex-runner/src/CodexSkillStager.ts)) e traduce la configurazione MCP nel runner ([CodexConfigBuilder](https://github.com/cyrusagents/cyrus/blob/b71e70f0/packages/codex-runner/src/config/CodexConfigBuilder.ts)). Overlord usa la stessa distinzione tra ambito globale e repository, ma lascia a Codex CLI la persistenza dei server MCP nella sua home condivisa. Le integrazioni di Overlord possono aggiungere server MCP limitati al singolo task senza cambiare la configurazione globale.

## Build

`npm run build` compila backend TypeScript e client Vite in `dist/ui`; `npm run dev` serve entrambi da Express. La console non è una seconda API e non accede direttamente a Docker, GitHub o Linear.
