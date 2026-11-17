import type { ReactNode } from "react";

export function Badge({ value }: { value: string }) {
  const label =
    (
      {
        reconnecting: "Riconnessione",
        needs_attention: "Serve intervento",
        interrupted: "Serve intervento",
        done: "Completato",
        waiting: "In attesa",
        enabled: "Attiva",
        disabled: "Disattivata",
        open: "Aperto",
        in_progress: "In esecuzione",
        completed: "Completato",
        canceled: "Annullato",
        cancelled: "Annullato",
        failed: "Errore",
        running: "In esecuzione",
        queued: "In coda",
        ready: "Pronto",
        starting: "In avvio",
        idle: "In attesa",
        busy: "In uso",
        terminated: "Arrestato",
        stopped: "Spento",
        suspended: "Sospeso",
        archived: "Archiviato",
        planned: "Da preparare",
        unhealthy: "Da verificare",
        terminating: "In arresto",
        provisioning: "In preparazione",
        passed: "Superata",
        not_run: "Non eseguita",
        succeeded: "Completato",
        sending: "Invio in corso",
        pending: "In coda",
        ready_to_continue: "Pronto per continuare",
      } as Record<string, string>
    )[value] ?? value;
  return (
    <span className={`badge badge-${value.replaceAll(/[^a-z0-9]+/gi, "-").toLowerCase()}`}>
      {label}
    </span>
  );
}

export function Panel({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="panel">
      <div className="panel-heading">
        <h2>{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

export function PageHeader({
  eyebrow,
  title,
  description,
  action,
}: {
  eyebrow: string;
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <header className="page-header">
      <div>
        <p className="eyebrow">{eyebrow}</p>
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      {action}
    </header>
  );
}

export function Empty({ title, description }: { title: string; description: string }) {
  return (
    <div className="empty">
      <strong>{title}</strong>
      <p>{description}</p>
    </div>
  );
}

export function Notice({
  children,
  tone = "info",
}: {
  children: ReactNode;
  tone?: "info" | "error" | "success";
}) {
  return (
    <p className={`notice notice-${tone}`} role="status">
      {children}
    </p>
  );
}
