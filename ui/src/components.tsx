import { createContext, useContext, type ReactNode } from "react";
import type { Poll } from "./poll";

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

/** A row of numbered steps. Steps before `current` are done; the ones `canSelect` allows can be opened. */
export function Timeline({
  labels,
  current,
  canSelect,
  onSelect,
}: {
  labels: readonly string[];
  current: number;
  canSelect: (index: number) => boolean;
  onSelect: (index: number) => void;
}) {
  return (
    <ol className="timeline" aria-label="Steps">
      {labels.map((label, index) => (
        <li
          key={label}
          className={index < current ? "done" : index === current ? "current" : ""}
          aria-current={index === current ? "step" : undefined}
        >
          <button
            type="button"
            disabled={!canSelect(index)}
            onClick={() => onSelect(index)}
            aria-label={`Step ${index + 1}: ${label}`}
          >
            <span className="steps-mark" aria-hidden="true">
              {index < current ? "✓" : index + 1}
            </span>
            {label}
          </button>
        </li>
      ))}
    </ol>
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

/** The Overlord mark: a square with an amber notch, the same notch that marks what waits for you. */
export function BrandMark({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" aria-hidden="true">
      <rect
        x="2"
        y="2"
        width="16"
        height="16"
        rx="4"
        fill="none"
        stroke="#17191b"
        strokeWidth="1.5"
      />
      <rect x="2" y="6" width="3" height="8" fill="#d98a0b" />
    </svg>
  );
}

const NestedPage = createContext(false);

/** Pages shown inside another page (a tab of Settings) keep their title as a second level heading. */
export function NestedPages({ children }: { children: ReactNode }) {
  return <NestedPage.Provider value={true}>{children}</NestedPage.Provider>;
}

export function Tabs<T extends string>({
  label,
  tabs,
  value,
  onChange,
}: {
  label: string;
  tabs: readonly (readonly [T, string])[];
  value: T;
  onChange: (next: T) => void;
}) {
  return (
    <div className="tabs" role="tablist" aria-label={label}>
      {tabs.map(([id, text]) => (
        <button
          key={id}
          role="tab"
          className="tab"
          aria-selected={value === id}
          onClick={() => onChange(id)}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

export function PageHeader({
  title,
  description,
  action,
}: {
  /** Kept so callers compile; the navigation already says where you are. */
  eyebrow?: string;
  title: string;
  description: string;
  action?: ReactNode;
}) {
  const nested = useContext(NestedPage);
  return (
    <header className={nested ? "page-header page-header-nested" : "page-header"}>
      <div>
        {nested ? <h2>{title}</h2> : <h1>{title}</h1>}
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
  tone?: "info" | "error" | "success" | "ask";
}) {
  return (
    <p className={`notice notice-${tone}`} role="status">
      {children}
    </p>
  );
}

/** Says that a polled resource could not be read, and how old what is on screen is. */
export function PollNotice({ poll, what }: { poll: Poll<unknown>; what: string }) {
  if (!poll.error) return null;
  return (
    <Notice tone="error">
      {poll.stale
        ? `Could not refresh ${what}, showing data from ${new Date(poll.updatedAt!).toLocaleTimeString("en-US")}`
        : `Could not load ${what}`}
      : {poll.error}{" "}
      <button type="button" className="text-button" onClick={() => void poll.refresh()}>
        Retry
      </button>
    </Notice>
  );
}
