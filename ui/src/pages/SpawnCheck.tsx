import { useState } from "react";
import { AlertTriangle, CheckCircle2, Loader2, XCircle } from "lucide-react";
import { api } from "../api";
import { Notice } from "../components";

type CheckStatus = "ok" | "problem" | "warning" | "building";
interface SpawnCheck {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  fix?: string;
}
interface SpawnCheckResult {
  ready: boolean;
  checks: SpawnCheck[];
}

const icon = (status: CheckStatus) =>
  status === "ok" ? (
    <CheckCircle2 size={16} />
  ) : status === "problem" ? (
    <XCircle size={16} />
  ) : status === "warning" ? (
    <AlertTriangle size={16} />
  ) : (
    <Loader2 size={16} className="spin" />
  );

/**
 * "Can an agent start here?" answered before it tries: definition, credentials, image and GitHub,
 * all together, each problem with what to do about it.
 */
export function SpawnCheckPanel({ environmentId }: { environmentId: string }) {
  const [result, setResult] = useState<SpawnCheckResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function run(build: boolean) {
    setBusy(true);
    setError("");
    try {
      setResult(
        await api<SpawnCheckResult>(
          `/spawn-check?environmentId=${encodeURIComponent(environmentId)}${build ? "&build=1" : ""}`,
        ),
      );
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  const needsBuild = result?.checks.some(
    (check) => check.id === "image" && check.status === "problem" && /costruit/.test(check.detail),
  );
  return (
    <section className="spawn-check" aria-label="Verifica prima di avviare">
      <h3>Verifica prima di avviare</h3>
      <p className="helper">
        Controlla tutto quello che serve a un agente per partire in «{environmentId}»: ambiente,
        accessi, immagine e GitHub. Non avvia nulla e non costa nulla.
      </p>
      <div className="actions-row">
        <button className="button" disabled={busy} onClick={() => void run(false)}>
          {busy ? "Controllo…" : "Verifica ambiente"}
        </button>
        {needsBuild && (
          <button className="button" disabled={busy} onClick={() => void run(true)}>
            Costruisci immagine
          </button>
        )}
      </div>
      {error && <Notice tone="error">{error}</Notice>}
      {result && (
        <>
          <Notice tone={result.ready ? "success" : "error"}>
            {result.ready
              ? "Un agente può partire."
              : "Un agente non può ancora partire: sistema i punti segnati."}
          </Notice>
          <ul className="spawn-check-list">
            {result.checks.map((check, index) => (
              <li key={`${check.id}-${index}`} className={`spawn-check-${check.status}`}>
                {icon(check.status)}
                <span>
                  <strong>{check.label}.</strong> {check.detail}
                  {check.fix && <em> {check.fix}</em>}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
