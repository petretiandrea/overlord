import { useEffect, useState } from "react";
import { BookOpen, Network, Plus, Trash2 } from "lucide-react";
import { api, type McpServer, type Skill } from "../api";
import { Empty, Notice, PageHeader, Panel } from "../components";

function skillFields(skill: Skill): { description: string; instructions: string } {
  const match = skill.content.match(/^---\n[\s\S]*?description: (.+)\n---\n\n([\s\S]*)$/);
  if (!match) return { description: "", instructions: skill.content };
  let description = match[1];
  try {
    description = JSON.parse(match[1]) as string;
  } catch {
    /* externally created skill */
  }
  return { description, instructions: match[2].trim() };
}

export function AgentPage() {
  const [skills, setSkills] = useState<Skill[]>([]);
  const [servers, setServers] = useState<McpServer[]>([]);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [instructions, setInstructions] = useState("");
  const [externalSkill, setExternalSkill] = useState(false);
  const [mcpName, setMcpName] = useState("");
  const [transport, setTransport] = useState<"http" | "stdio">("http");
  const [url, setUrl] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function refresh() {
    try {
      const [nextSkills, nextServers] = await Promise.all([
        api<Skill[]>("/agent/skills"),
        api<McpServer[]>("/agent/mcp"),
      ]);
      setSkills(nextSkills);
      setServers(nextServers);
    } catch (reason) {
      setError(String(reason));
    }
  }
  useEffect(() => {
    void refresh();
  }, []);

  async function perform(action: () => Promise<void>, success: string) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await action();
      await refresh();
      setMessage(success);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  function editSkill(skill: Skill) {
    const fields = skillFields(skill);
    setName(skill.name);
    setDescription(fields.description);
    setInstructions(fields.instructions);
    setExternalSkill(!skill.managed);
    document.getElementById("skill-editor")?.scrollIntoView({ behavior: "smooth" });
  }

  return (
    <>
      <PageHeader
        eyebrow="CODEX"
        title="Agente"
        description="Definisci cosa sa fare Codex e quali strumenti può usare in ogni workspace."
      />
      {error && <Notice tone="error">{error}</Notice>}
      {message && <Notice tone="success">{message}</Notice>}
      <div className="agent-intro">
        <div>
          <BookOpen size={22} />
          <strong>Skill</strong>
          <p>
            Le skill globali valgono per tutti i progetti. Le skill nel repository restano
            specifiche del progetto.
          </p>
        </div>
        <div>
          <Network size={22} />
          <strong>MCP</strong>
          <p>
            I server globali sono caricati da Codex nei container. Il server Linear è aggiunto da
            Overlord al task.
          </p>
        </div>
      </div>
      <div className="activity-grid">
        <div className="stack">
          <Panel title="Skill globali" action={<span className="count">{skills.length}</span>}>
            {skills.length ? (
              skills.map((skill) => (
                <div className="related-row" key={skill.name}>
                  <div>
                    <strong>{skill.name}</strong>
                    <small>
                      {skill.managed
                        ? "Gestita da Overlord"
                        : "Installata esternamente · sola lettura"}
                    </small>
                  </div>
                  <div className="actions-row">
                    <button className="text-button" onClick={() => editSkill(skill)}>
                      Apri
                    </button>
                    {skill.managed && (
                      <button
                        className="icon-button danger"
                        aria-label={`Elimina skill ${skill.name}`}
                        disabled={busy}
                        onClick={() => {
                          if (confirm(`Eliminare la skill ${skill.name}?`))
                            void perform(async () => {
                              await api(`/agent/skills/${skill.name}`, { method: "DELETE" });
                            }, "Skill eliminata.");
                        }}
                      >
                        <Trash2 size={16} />
                      </button>
                    )}
                  </div>
                </div>
              ))
            ) : (
              <Empty
                title="Nessuna skill globale"
                description="Aggiungi una skill per renderla disponibile in tutti i workspace."
              />
            )}
          </Panel>
          <Panel title={name ? `Skill · ${name}` : "Nuova skill"}>
            {externalSkill && (
              <Notice>
                Questa skill è stata installata fuori da Overlord. Puoi leggerla qui e modificarla
                nella sua directory.
              </Notice>
            )}
            <form
              id="skill-editor"
              className="stack compact"
              onSubmit={(event) => {
                event.preventDefault();
                void perform(async () => {
                  await api(`/agent/skills/${encodeURIComponent(name)}`, {
                    method: "PUT",
                    body: JSON.stringify({ description, instructions }),
                  });
                }, "Skill salvata. Sarà disponibile nella prossima esecuzione agente.");
              }}
            >
              <label>
                Nome
                <input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  pattern="[a-z][a-z0-9-]{0,63}"
                  placeholder="review-code"
                  disabled={externalSkill}
                  required
                />
              </label>
              <label>
                Quando usarla
                <input
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                  placeholder="Usa per revisionare modifiche al codice"
                  disabled={externalSkill}
                  required
                />
              </label>
              <label>
                Istruzioni Markdown
                <textarea
                  value={instructions}
                  onChange={(event) => setInstructions(event.target.value)}
                  rows={10}
                  placeholder="Spiega i passi della skill…"
                  disabled={externalSkill}
                  required
                />
              </label>
              <div className="actions-row">
                {!externalSkill && (
                  <button className="button button-primary" disabled={busy}>
                    <Plus size={16} /> Salva skill
                  </button>
                )}
                <button
                  className="button button-secondary"
                  type="button"
                  onClick={() => {
                    setName("");
                    setDescription("");
                    setInstructions("");
                    setExternalSkill(false);
                  }}
                >
                  Nuova
                </button>
              </div>
            </form>
          </Panel>
        </div>
        <div className="stack">
          <Panel
            title="Server MCP globali"
            action={<span className="count">{servers.length}</span>}
          >
            {servers.length ? (
              servers.map((server) => (
                <div className="related-row" key={server.name}>
                  <div>
                    <strong>{server.name}</strong>
                    <small>
                      {server.url ??
                        [server.command, ...(server.args ?? [])].filter(Boolean).join(" ")}
                    </small>
                  </div>
                  {server.name !== "overlord_linear" && (
                    <button
                      className="icon-button danger"
                      aria-label={`Rimuovi MCP ${server.name}`}
                      disabled={busy}
                      onClick={() => {
                        if (confirm(`Rimuovere il server MCP ${server.name}?`))
                          void perform(async () => {
                            await api(`/agent/mcp/${server.name}`, { method: "DELETE" });
                          }, "Server MCP rimosso.");
                      }}
                    >
                      <Trash2 size={16} />
                    </button>
                  )}
                </div>
              ))
            ) : (
              <Empty
                title="Nessun MCP globale"
                description="Il server Linear viene aggiunto automaticamente solo ai task Linear."
              />
            )}
          </Panel>
          <Panel title="Aggiungi server MCP">
            <form
              className="stack compact"
              onSubmit={(event) => {
                event.preventDefault();
                void perform(async () => {
                  await api("/agent/mcp", {
                    method: "POST",
                    body: JSON.stringify({
                      name: mcpName,
                      type: transport,
                      ...(transport === "http"
                        ? { url }
                        : {
                            command,
                            args: args
                              .split(/\r?\n/)
                              .map((item) => item.trim())
                              .filter(Boolean),
                          }),
                    }),
                  });
                  setMcpName("");
                  setUrl("");
                  setCommand("");
                  setArgs("");
                }, "Server MCP aggiunto. Sarà disponibile nella prossima run Codex.");
              }}
            >
              <label>
                Nome
                <input
                  value={mcpName}
                  onChange={(event) => setMcpName(event.target.value)}
                  pattern="[a-z][a-z0-9_-]{0,63}"
                  placeholder="docs"
                  required
                />
              </label>
              <label>
                Trasporto
                <select
                  value={transport}
                  onChange={(event) => setTransport(event.target.value as typeof transport)}
                >
                  <option value="http">HTTP remoto</option>
                  <option value="stdio">Processo nel container</option>
                </select>
              </label>
              {transport === "http" ? (
                <label>
                  URL HTTPS
                  <input
                    type="url"
                    value={url}
                    onChange={(event) => setUrl(event.target.value)}
                    placeholder="https://example.com/mcp"
                    required
                  />
                </label>
              ) : (
                <>
                  <label>
                    Comando nel container
                    <input
                      value={command}
                      onChange={(event) => setCommand(event.target.value)}
                      placeholder="npx"
                      required
                    />
                  </label>
                  <label>
                    Argomenti, uno per riga
                    <textarea
                      value={args}
                      onChange={(event) => setArgs(event.target.value)}
                      rows={4}
                      placeholder="-y\n@vendor/mcp-server"
                    />
                  </label>
                </>
              )}
              <button className="button button-primary" disabled={busy}>
                <Plus size={16} /> Aggiungi MCP
              </button>
            </form>
            <p className="helper">
              Per server con credenziali, configura Codex nella home condivisa e fornisci le
              variabili d’ambiente nel Dev Container. Overlord non salva segreti MCP in questo form.
            </p>
          </Panel>
          <Panel title="Skill del repository">
            <p className="panel-description">
              Aggiungi <code>.agents/skills/&lt;nome&gt;/SKILL.md</code> nel repository. Codex le
              trova nel worktree del progetto; Overlord non le copia né le modifica.
            </p>
            <p className="helper">
              La recipe <code>overlord.yaml</code> continua a definire ambiente, modello opzionale,
              controlli e retention.
            </p>
          </Panel>
        </div>
      </div>
    </>
  );
}
