import type { ScheduleConfig } from "@overlord/core/domain";
import { channelEvent, titleOf, type Ingest, type Provider } from "@overlord/provider";
import { replyFromConfig } from "../reply-plugins.js";

const ranges = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 6],
] as const;

/** Parses one cron field into the set of allowed values; throws on anything malformed. */
function field(
  text: string,
  [min, max]: readonly [number, number],
  dayOfWeek: boolean,
): Set<number> {
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const match = /^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!match) throw new Error(`Invalid cron field: ${text}`);
    const step = match[2] === undefined ? 1 : Number(match[2]);
    if (step < 1) throw new Error(`Invalid cron step: ${text}`);
    let [from, to] = [min, max];
    if (match[1] !== "*") {
      const [a, b] = match[1].split("-").map(Number);
      from = a;
      // `N/step` means "from N to the end", like most cron implementations.
      to = b ?? (match[2] === undefined ? a : max);
    }
    if (from < min || to > (dayOfWeek ? 7 : max) || from > to)
      throw new Error(`Cron value out of range: ${text}`);
    for (let value = from; value <= to; value += step)
      values.add(dayOfWeek && value === 7 ? 0 : value);
  }
  return values;
}

export interface Cron {
  minute: Set<number>;
  hour: Set<number>;
  day: Set<number>;
  month: Set<number>;
  weekday: Set<number>;
  /** Day-of-month and day-of-week both restricted: either may match (classic cron). */
  dayOr: boolean;
}

export function parseCron(expression: string): Cron {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5)
    throw new Error("Cron requires 5 fields: minute hour day month day-of-week");
  const [minute, hour, day, month, weekday] = parts.map((part, index) =>
    field(part, ranges[index], index === 4),
  );
  return { minute, hour, day, month, weekday, dayOr: parts[2] !== "*" && parts[4] !== "*" };
}

export function cronMatches(cron: Cron, date: Date): boolean {
  if (
    !cron.minute.has(date.getUTCMinutes()) ||
    !cron.hour.has(date.getUTCHours()) ||
    !cron.month.has(date.getUTCMonth() + 1)
  )
    return false;
  const day = cron.day.has(date.getUTCDate());
  const weekday = cron.weekday.has(date.getUTCDay());
  return cron.dayOr ? day || weekday : day && weekday;
}

/** Next UTC minute after `from` that matches, looking at most 366 days ahead. */
export function nextRun(expression: string, from: number): string | undefined {
  const cron = parseCron(expression);
  const start = Math.floor(from / 60_000) + 1;
  for (let minute = start; minute < start + 366 * 24 * 60; minute++)
    if (cronMatches(cron, new Date(minute * 60_000)))
      return new Date(minute * 60_000).toISOString();
  return undefined;
}

const minuteOf = (time: number) => Math.floor(time / 60_000);

/**
 * Starts Work on schedule. Each (schedule, minute) is its own resource and delivery, so a duplicate tick
 * (restart, second controller) can never create two Works. Ticks missed while stopped are not
 * replayed: a schedule describes "when running", not a backlog.
 */
export class SchedulePoller {
  /** Most recent start per schedule (ISO), for the console. */
  readonly lastStarted = new Map<string, string>();
  private last: number;
  private timer?: NodeJS.Timeout;
  private busy = false;
  constructor(
    private readonly schedules: () => readonly ScheduleConfig[],
    private readonly ingest: Ingest,
    private readonly now: () => number = Date.now,
    private readonly onError: (id: string, error: unknown) => void = (id, error) =>
      console.error("Schedule failed", id, error instanceof Error ? error.message : error),
  ) {
    this.last = minuteOf(now());
  }
  start(intervalMs = 15_000): () => void {
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
    return () => clearInterval(this.timer);
  }
  /** Evaluates every minute elapsed since the previous tick (at most the last 5). */
  async tick(): Promise<string[]> {
    if (this.busy) return [];
    this.busy = true;
    const started: string[] = [];
    try {
      const current = minuteOf(this.now());
      const from = Math.max(this.last + 1, current - 4);
      this.last = Math.max(this.last, current);
      for (let minute = from; minute <= current; minute++) {
        const date = new Date(minute * 60_000);
        for (const schedule of this.schedules()) {
          if (!schedule.enabled) continue;
          try {
            if (!cronMatches(parseCron(schedule.cron), date)) continue;
            const run = `${schedule.id}:${date.toISOString()}`;
            const result = await this.ingest(
              channelEvent({
                integrationId: `schedule:${schedule.id}`,
                resource: { type: "run", id: run, title: titleOf(schedule.prompt) },
                delivery: run,
                actor: "scheduler",
                context: { trigger: "schedule", schedule: schedule.id },
                input: schedule.prompt,
                repositoryHints: schedule.repositoryHints,
                reply: replyFromConfig(schedule.reply) ?? null,
              }),
            );
            if (result.record.status !== "routed") throw new Error(result.record.reason);
            started.push(schedule.id);
            this.lastStarted.set(schedule.id, date.toISOString());
          } catch (error) {
            this.onError(schedule.id, error);
          }
        }
      }
    } finally {
      this.busy = false;
    }
    return started;
  }
}

/** Recurring Work from `execution.schedules` (cron, UTC). */
export function scheduleProvider(): Provider {
  let poller: SchedulePoller | undefined;
  return {
    id: "schedules",
    descriptor: { name: "Schedules" },
    status: (host) => {
      const schedules = host.execution().schedules ?? [];
      return {
        id: "schedules",
        label: "Schedules",
        configured: !!poller,
        checks: [],
        endpoints: [],
        activity: schedules.map((schedule) => ({
          id: schedule.id,
          at: poller?.lastStarted.get(schedule.id),
          result: schedule.enabled
            ? `next: ${nextRun(schedule.cron, Date.now()) ?? "—"}`
            : "paused",
        })),
      };
    },
    start: (host) => {
      poller = new SchedulePoller(() => host.execution().schedules ?? [], host.ingest);
      return poller.start();
    },
  };
}
