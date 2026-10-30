import type { ConversationAgent, ConversationPlatform } from "./agent.js";
import type { Store } from "./store.js";

export class ConversationCoordinator implements ConversationPlatform {
  private readonly sessionTails = new Map<string, Promise<void>>();

  constructor(
    private readonly store: Store,
    private readonly agent: ConversationAgent,
  ) {}

  async runTurn(
    sessionKey: string,
    request: Parameters<ConversationPlatform["runTurn"]>[1],
    turnKey?: string,
  ): ReturnType<ConversationPlatform["runTurn"]> {
    const previous = this.sessionTails.get(sessionKey) ?? Promise.resolve();
    const turn = previous.then(async () => {
      const cached = turnKey ? this.store.getConversationTurn(sessionKey, turnKey) : null;
      if (cached) return cached;
      const threadId = this.store.getConversationThread(sessionKey);
      const result = await this.agent.runTurn({ ...request, ...(threadId ? { threadId } : {}) });
      if (turnKey) this.store.saveConversationTurn(sessionKey, turnKey, result);
      else if (result.threadId) this.store.saveConversationThread(sessionKey, result.threadId);
      return result;
    });
    const tail = turn.then(
      () => {},
      () => {},
    );
    this.sessionTails.set(sessionKey, tail);
    try {
      return await turn;
    } finally {
      if (this.sessionTails.get(sessionKey) === tail) this.sessionTails.delete(sessionKey);
    }
  }
}
