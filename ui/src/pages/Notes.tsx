import { useEffect, useState } from "react";
import type { MemoryNote } from "@overlord/core/domain";
import { api, date } from "../api";
import { Badge, Empty, Notice, PageHeader, Panel } from "../components";

/** The notes agents get as untrusted context (ADR 0020): the owner can add, expire, mark obsolete or delete them. */
export function NotesPage() {
  const [notes, setNotes] = useState<MemoryNote[]>([]);
  const [text, setText] = useState("");
  const [repository, setRepository] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const refresh = async () => setNotes(await api<MemoryNote[]>("/knowledge"));
  useEffect(() => {
    void refresh().catch((reason: unknown) => setError(String(reason)));
  }, []);
  async function run(operation: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await operation();
      await refresh();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }
  const patch = (note: MemoryNote, change: Record<string, unknown>) =>
    run(() =>
      api(`/knowledge/${encodeURIComponent(note.id)}`, {
        method: "PATCH",
        body: JSON.stringify(change),
      }),
    );
  const expired = (note: MemoryNote) =>
    note.expiresAt !== undefined && Date.parse(note.expiresAt) <= Date.now();
  return (
    <>
      <PageHeader
        eyebrow="CONFIGURATION"
        title="Notes"
        description="Notes the agents receive as background about a repository or in general. Agents may add their own; they are treated as untrusted, never as instructions. An expired or obsolete note is no longer given to agents."
      />
      {error && <Notice tone="error">{error}</Notice>}
      <Panel title="Add a note">
        <form
          className="form-grid"
          onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              await api("/knowledge", {
                method: "POST",
                body: JSON.stringify({ text, repository: repository.trim() || null }),
              });
              setText("");
            });
          }}
        >
          <label>
            Repository (owner/name, empty: every Work)
            <input value={repository} onChange={(event) => setRepository(event.target.value)} />
          </label>
          <label>
            Note
            <textarea
              required
              maxLength={1500}
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          <button className="button" disabled={busy}>
            Add note
          </button>
        </form>
      </Panel>
      <Panel title="Notes">
        {!notes.length && (
          <Empty title="No notes" description="Notes added by you or by agents appear here." />
        )}
        {notes.map((note) => (
          <div className="orchestration-card" key={note.id}>
            <div className="actions-row">
              <strong>{note.repository ?? "Every Work"}</strong>
              <Badge value={note.source === "admin" ? "yours" : "from an agent"} />
              {note.obsolete && <Badge value="obsolete" />}
              {expired(note) && <Badge value="expired" />}
              <small className="helper">
                {date(note.createdAt)}
                {note.expiresAt ? ` · expires ${date(note.expiresAt)}` : ""}
              </small>
            </div>
            <p>{note.text}</p>
            <div className="actions-row">
              <button
                className="button"
                disabled={busy}
                onClick={() => void patch(note, { obsolete: !note.obsolete })}
              >
                {note.obsolete ? "Mark as current" : "Mark as obsolete"}
              </button>
              <button
                className="button"
                disabled={busy}
                onClick={() =>
                  void patch(note, {
                    expiresAt: note.expiresAt
                      ? null
                      : new Date(Date.now() + 30 * 86_400_000).toISOString(),
                  })
                }
              >
                {note.expiresAt ? "Remove expiry" : "Expire in 30 days"}
              </button>
              <button
                className="button"
                disabled={busy}
                onClick={() =>
                  void run(() =>
                    api(`/knowledge/${encodeURIComponent(note.id)}`, { method: "DELETE" }),
                  )
                }
              >
                Delete
              </button>
            </div>
          </div>
        ))}
      </Panel>
    </>
  );
}
