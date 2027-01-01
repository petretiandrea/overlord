import { useEffect, useMemo, useState } from "react";
import type { RegistrySkill } from "@overlord/core/domain";
import { api } from "../api";
import { Badge, Empty, Notice, Panel } from "../components";

interface CatalogSkill {
  path: string;
  id: string;
  name: string;
  description: string;
  files: string[];
  ignored: string[];
  missing: string[];
}
interface Catalog {
  repo: string;
  ref: string;
  commit: string;
  plugins: { name: string; description?: string; skills: CatalogSkill[] }[];
  external: { name: string; repo: string }[];
  skipped: { path: string; reason: string }[];
}
interface InstallResult {
  created: { id: string; version: number; path: string; missing?: string[] }[];
  failed: { path: string; reason: string }[];
}

/**
 * Brings skills in from a public GitHub repository or marketplace: pick a source, see what it offers at one commit,
 * choose, and install them as drafts. Nothing becomes usable until someone activates it on the list above.
 */
export function SkillImportPanel({
  installed,
  onInstalled,
}: {
  installed: readonly RegistrySkill[];
  onInstalled: () => Promise<void>;
}) {
  const [sources, setSources] = useState<string[]>([]);
  const [input, setInput] = useState("");
  const [catalog, setCatalog] = useState<Catalog>();
  const [browsed, setBrowsed] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [prefix, setPrefix] = useState("");
  const [result, setResult] = useState<InstallResult>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void api<{ sources: string[] }>("/registry/sources")
      .then((data) => setSources(data.sources))
      .catch((reason: unknown) => setError(String(reason)));
  }, []);

  async function guard(operation: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await operation();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }
  const browse = (source: string) =>
    guard(async () => {
      setResult(undefined);
      setPicked(new Set());
      setCatalog(undefined);
      const found = await api<Catalog>("/registry/sources/catalog", {
        method: "POST",
        body: JSON.stringify({ source }),
      });
      setCatalog(found);
      setBrowsed(source);
    });
  const save = (source: string) =>
    guard(async () => {
      const saved = await api<{ source: string }>("/registry/sources", {
        method: "PUT",
        body: JSON.stringify({ source }),
      });
      setSources((current) => [...new Set([...current, saved.source])]);
    });
  const forget = (source: string) =>
    guard(async () => {
      await api("/registry/sources", { method: "DELETE", body: JSON.stringify({ source }) });
      setSources((current) => current.filter((item) => item !== source));
    });
  const install = () =>
    guard(async () => {
      const done = await api<InstallResult>("/registry/sources/install", {
        method: "POST",
        body: JSON.stringify({
          source: browsed,
          paths: [...picked],
          ...(prefix.trim() && { prefix: prefix.trim() }),
        }),
      });
      setResult(done);
      setPicked(new Set(done.failed.map((item) => item.path)));
      await onInstalled();
    });

  const fromHere = useMemo(() => {
    const versions = new Map<string, number>();
    for (const skill of installed) {
      const source = skill.source;
      if (catalog && source?.repo === catalog.repo)
        versions.set(source.path, Math.max(versions.get(source.path) ?? 0, skill.version));
    }
    return versions;
  }, [installed, catalog?.repo]);
  const needle = filter.trim().toLowerCase();
  const matches = (skill: CatalogSkill) =>
    !needle || `${skill.name} ${skill.description}`.toLowerCase().includes(needle);
  const toggle = (paths: string[], on: boolean) =>
    setPicked((current) => {
      const next = new Set(current);
      for (const path of paths)
        if (on) next.add(path);
        else next.delete(path);
      return next;
    });

  return (
    <Panel title="Import skills from GitHub">
      <p className="helper">
        Point at a public repository, or a marketplace such as <code>mattpocock/skills</code>. You
        see what it offers, choose, and the skills arrive as drafts with the commit they came from.
        Only the skill text and the reference files next to it are read; scripts are not. A skill is
        text an agent follows, so read it before you activate it.
      </p>
      {error && <Notice tone="error">{error}</Notice>}
      <div className="actions-row">
        <input
          value={input}
          onChange={(event) => setInput(event.target.value)}
          placeholder="owner/repo, owner/repo@tag or a github.com URL"
          aria-label="GitHub repository"
        />
        <button
          className="button"
          disabled={busy || !input.trim()}
          onClick={() => void browse(input.trim())}
        >
          Browse
        </button>
      </div>
      {sources.length > 0 && (
        <div className="actions-row">
          <small className="helper">Saved:</small>
          {sources.map((source) => (
            <span className="actions-row" key={source}>
              <button className="button" disabled={busy} onClick={() => void browse(source)}>
                {source}
              </button>
              <button
                className="button"
                disabled={busy}
                aria-label={`Forget ${source}`}
                onClick={() => void forget(source)}
              >
                Forget
              </button>
            </span>
          ))}
        </div>
      )}
      {catalog && (
        <>
          <div className="actions-row">
            <strong>{catalog.repo}</strong>
            <small className="helper">
              {catalog.ref} · {catalog.commit.slice(0, 8)}
            </small>
            {!sources.includes(browsed) && (
              <button className="button" disabled={busy} onClick={() => void save(browsed)}>
                Save this source
              </button>
            )}
          </div>
          <div className="actions-row">
            <input
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder="Filter skills"
              aria-label="Filter skills"
            />
          </div>
          {catalog.external.map((entry) => (
            <Notice key={entry.name}>
              The plugin {entry.name} lives in {entry.repo}.{" "}
              <button className="button" disabled={busy} onClick={() => void browse(entry.repo)}>
                Browse it
              </button>
            </Notice>
          ))}
          {!catalog.plugins.length && (
            <Empty
              title="No skills found"
              description="This repository has no SKILL.md files, or its marketplace lists none."
            />
          )}
          {catalog.plugins.map((plugin) => {
            const visible = plugin.skills.filter(matches);
            const all = visible.map((skill) => skill.path);
            const allOn = all.length > 0 && all.every((path) => picked.has(path));
            return (
              <div className="orchestration-card" key={plugin.name}>
                <div className="actions-row">
                  <strong>{plugin.name}</strong>
                  <small className="helper">
                    {plugin.skills.length} skills
                    {plugin.description ? ` · ${plugin.description}` : ""}
                  </small>
                  {all.length > 0 && (
                    <button className="button" onClick={() => toggle(all, !allOn)}>
                      {allOn ? "Clear" : "Select all shown"}
                    </button>
                  )}
                </div>
                {visible.map((skill) => {
                  const version = fromHere.get(skill.path);
                  return (
                    <label className="skill-row" key={skill.path}>
                      <input
                        type="checkbox"
                        checked={picked.has(skill.path)}
                        onChange={(event) => toggle([skill.path], event.target.checked)}
                      />
                      <span>
                        <strong>{skill.name}</strong>
                        {version !== undefined && <Badge value={`installed v${version}`} />}
                        <small className="helper">{skill.description}</small>
                        {(skill.files.length > 0 || skill.ignored.length > 0) && (
                          <small className="helper">
                            {skill.files.length > 0 &&
                              `With ${skill.files.length} reference ${skill.files.length === 1 ? "file" : "files"}. `}
                            {skill.ignored.length > 0 &&
                              `Not imported: ${skill.ignored.length} other ${skill.ignored.length === 1 ? "file" : "files"} (scripts, manifests).`}
                          </small>
                        )}
                        {skill.missing.length > 0 && (
                          <small className="helper">
                            <strong>Incomplete:</strong> it refers to files that are not imported (
                            {skill.missing.join(", ")}).
                          </small>
                        )}
                      </span>
                    </label>
                  );
                })}
                {!visible.length && <small className="helper">Nothing matches the filter.</small>}
              </div>
            );
          })}
          {catalog.skipped.length > 0 && (
            <Notice>
              Not readable:{" "}
              {catalog.skipped.map((item) => `${item.path} (${item.reason})`).join("; ")}
            </Notice>
          )}
          {catalog.plugins.length > 0 && (
            <div className="actions-row">
              <input
                value={prefix}
                onChange={(event) => setPrefix(event.target.value)}
                placeholder="Id prefix (optional)"
                aria-label="Id prefix"
              />
              <button
                className="button"
                disabled={busy || !picked.size}
                onClick={() => void install()}
              >
                Install {picked.size || ""} as drafts
              </button>
            </div>
          )}
          {result && (
            <>
              {result.created.length > 0 && (
                <Notice tone="success">
                  Added as drafts:{" "}
                  {result.created.map((item) => `${item.id} v${item.version}`).join(", ")}. Read
                  them in the list above, then activate.
                </Notice>
              )}
              {result.created.some((item) => item.missing) && (
                <Notice tone="error">
                  Incomplete, these refer to files that were not imported:{" "}
                  {result.created
                    .filter((item) => item.missing)
                    .map((item) => `${item.id} (${item.missing!.join(", ")})`)
                    .join("; ")}
                  . Read them before activating.
                </Notice>
              )}
              {result.failed.length > 0 && (
                <Notice tone="error">
                  Not installed:{" "}
                  {result.failed.map((item) => `${item.path} (${item.reason})`).join("; ")}. Use an
                  id prefix when the id is taken.
                </Notice>
              )}
            </>
          )}
        </>
      )}
    </Panel>
  );
}
