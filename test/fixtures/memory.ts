/** A fake that keeps every aggregate in one object, seen as the composed repositories consumers ask for. */
export function memoryStores<T extends object>(fake: T) {
  return {
    uow: fake,
    works: fake,
    sessions: fake,
    inbox: fake,
    executions: fake,
    outbox: fake,
    environments: fake,
  } as unknown as Record<
    "uow" | "works" | "sessions" | "inbox" | "executions" | "outbox" | "environments",
    T
  >;
}
