import { useCallback, useEffect, useRef, useState } from "react";

/** What a polled resource looks like right now. */
export interface PollState<T> {
  /** The last value read; kept when a later read fails, and then it is stale. */
  data: T | undefined;
  /** Why the last read failed; empty once one succeeds again. */
  error: string;
  /** When `data` was read. */
  updatedAt: number | undefined;
}

export interface PollOptions<T> {
  intervalMs: number;
  /** A read that takes longer than this counts as failed, so a hung server does not look fine. */
  timeoutMs?: number;
  /** A live feed used instead of polling; polling takes over when it ends or fails. */
  subscribe?: (next: (value: T) => void, signal: AbortSignal) => Promise<void>;
}

const emptyState = { data: undefined, error: "", updatedAt: undefined };

export const errorMessage = (reason: unknown) =>
  reason instanceof Error ? reason.message : String(reason);

/** Reads a resource until stopped. Only the newest read or live value is ever reported. */
export function createPoller<T>(
  load: () => Promise<T>,
  onChange: (state: PollState<T>) => void,
  { intervalMs, timeoutMs = 30_000, subscribe }: PollOptions<T>,
) {
  let state: PollState<T> = emptyState;
  let latest = 0;
  let polling = !subscribe;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = new AbortController();
  const emit = (next: PollState<T>) => {
    state = next;
    onChange(next);
  };
  const succeed = (data: T) => emit({ data, error: "", updatedAt: Date.now() });

  async function refresh(): Promise<void> {
    if (stopped) return;
    clearTimeout(timer);
    const read = ++latest;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const data = await Promise.race([
        load(),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error("The server did not answer")), timeoutMs);
        }),
      ]);
      if (stopped || read !== latest) return;
      succeed(data);
    } catch (reason) {
      if (stopped || read !== latest) return;
      emit({ ...state, error: errorMessage(reason) });
    } finally {
      clearTimeout(deadline);
    }
    // A failed read is retried also while the live feed is up: the feed may stay silent.
    if (polling || state.error) timer = setTimeout(() => void refresh(), intervalMs);
  }

  if (subscribe) {
    const fallBack = () => {
      polling = true;
      void refresh();
    };
    subscribe((value) => {
      if (stopped) return;
      latest++;
      clearTimeout(timer);
      succeed(value);
    }, abort.signal).then(fallBack, fallBack);
  } else void refresh();

  return {
    refresh,
    stop() {
      stopped = true;
      clearTimeout(timer);
      abort.abort();
    },
  };
}

export interface Poll<T> extends PollState<T> {
  /** Nothing to show yet, neither a value nor an error. */
  loading: boolean;
  /** `data` is shown but could not be refreshed. */
  stale: boolean;
  refresh: () => Promise<void>;
}

/**
 * The console's way to keep a resource on screen up to date. `key` names the resource: changing it
 * starts over, `null` reads nothing. `load` may change between renders; call `refresh` to apply it.
 */
export function usePoll<T>(
  key: string | null,
  load: () => Promise<T>,
  options: PollOptions<T>,
): Poll<T> {
  const [held, setHeld] = useState<PollState<T> & { key: string | null }>({ ...emptyState, key });
  const loader = useRef(load);
  loader.current = load;
  const poller = useRef<ReturnType<typeof createPoller<T>>>(undefined);
  useEffect(() => {
    setHeld({ ...emptyState, key });
    if (key === null) return;
    const current = createPoller(
      () => loader.current(),
      (state) => setHeld({ ...state, key }),
      options,
    );
    poller.current = current;
    return () => {
      current.stop();
      poller.current = undefined;
    };
  }, [key]);
  const refresh = useCallback(async () => poller.current?.refresh(), []);
  // Until the effect runs, what is held still belongs to the previous key.
  const { data, error, updatedAt } = held.key === key ? held : (emptyState as PollState<T>);
  return {
    data,
    error,
    updatedAt,
    loading: data === undefined && !error,
    stale: data !== undefined && Boolean(error),
    refresh,
  };
}
