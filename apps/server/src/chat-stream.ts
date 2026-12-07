import type { ChatChannel, ChatMessage, ServerWsEvent } from "@thought-tour/shared";
import type { SecretVault } from "./secrets.js";

export type ChatDelta = { contentDelta?: string; reasoningDelta?: string };

interface PendingChatDelta {
  delta: ChatDelta;
  tails: ChatDelta;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Coalesces streaming model text and reasoning deltas into 60ms WebSocket frames
 * while holding back partial secret prefixes via SecretVault.
 */
export class ChatStreamBuffer {
  private readonly pending = new Map<string, PendingChatDelta>();

  constructor(
    private readonly secrets: SecretVault,
    private readonly onBroadcast: (event: ServerWsEvent) => void,
    private readonly flushMs = 60
  ) {}

  appendDelta(channel: ChatChannel, message: ChatMessage, delta: ChatDelta): boolean {
    if (message.status === "ready" || message.status === "error") return false;
    const key = channel + ":" + message.id;
    const entry: PendingChatDelta = this.pending.get(key) ?? { delta: {}, tails: {} };
    this.pending.set(key, entry);

    for (const [field, property] of [
      ["contentDelta", "content"],
      ["reasoningDelta", "reasoning"]
    ] as const) {
      if (!delta[field]) continue;
      const { clean, tail } = this.secrets.redactStreamChunk((entry.tails[field] ?? "") + delta[field]);
      entry.tails[field] = tail;
      if (!clean) continue;
      message[property] = (message[property] ?? "") + clean;
      entry.delta[field] = (entry.delta[field] ?? "") + clean;
    }

    if (!entry.delta.contentDelta && !entry.delta.reasoningDelta) return false;

    entry.timer ??= setTimeout(() => this.flush(channel, message, false), this.flushMs);
    entry.timer.unref?.();
    return true;
  }

  flush(channel: ChatChannel, message: ChatMessage, final: boolean): void {
    const key = channel + ":" + message.id;
    const entry = this.pending.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.timer = undefined;

    if (final) {
      this.pending.delete(key);
      for (const [field, property] of [
        ["contentDelta", "content"],
        ["reasoningDelta", "reasoning"]
      ] as const) {
        const tail = entry.tails[field];
        if (!tail) continue;
        const clean = this.secrets.redact(tail);
        message[property] = (message[property] ?? "") + clean;
        entry.delta[field] = (entry.delta[field] ?? "") + clean;
      }
    }

    if (entry.delta.contentDelta || entry.delta.reasoningDelta) {
      this.onBroadcast({ type: "chat.delta", channel, messageId: message.id, ...entry.delta });
      entry.delta = {};
    }
  }

  clear(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
    }
    this.pending.clear();
  }
}
