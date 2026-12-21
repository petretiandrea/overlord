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
    (check) => check.id === "image" && check.status === "problem" && /built/.test(check.detail),
  );
  return (
    <section className="spawn-check" aria-label="Check before starting">
      <h3>Check before starting</h3>
      <p className="helper">
        Checks everything an agent needs to start in “{environmentId}”: environment, credentials,
        image and GitHub. It starts nothing and costs nothing.
      </p>
      <div className="actions-row">
        <button className="button" disabled={busy} onClick={() => void run(false)}>
          {busy ? "Checking…" : "Environment check"}
        </button>
        {needsBuild && (
          <button className="button" disabled={busy} onClick={() => void run(true)}>
            Build image
          </button>
        )}
      </div>
      {error && <Notice tone="error">{error}</Notice>}
      {result && (
        <>
          <Notice tone={result.ready ? "success" : "error"}>
            {result.ready
              ? "An agent can start."
              : "An agent cannot start yet: fix the items flagged below."}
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
