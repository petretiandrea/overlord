import type { ReactNode } from "react";

export function Badge({ value }: { value: string }) {
  const label =
    (
      {
        reconnecting: "Reconnecting",
        needs_attention: "Needs attention",
        interrupted: "Needs attention",
        done: "Completed",
        waiting: "Waiting",
        enabled: "Enabled",
        disabled: "Disabled",
        open: "Open",
        in_progress: "Running",
        completed: "Completed",
        canceled: "Canceled",
        cancelled: "Canceled",
        failed: "Failed",
        running: "Running",
        queued: "Queued",
        ready: "Ready",
        starting: "Starting",
        idle: "Waiting",
        busy: "In use",
        terminated: "Terminated",
        stopped: "Stopped",
        suspended: "Suspended",
        archived: "Archived",
        planned: "To prepare",
        unhealthy: "Needs checking",
        terminating: "Terminating",
        provisioning: "Provisioning",
        passed: "Passed",
        not_run: "Not run",
        succeeded: "Completed",
        sending: "Sending",
        pending: "Queued",
        ready_to_continue: "Ready to continue",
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
