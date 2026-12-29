export const SESSION_CHAT_LIMITS = Object.freeze({
  messageLength: 1024,
  messages: 50,
  retentionMs: 5 * 60 * 1000,
});

export interface SessionChatMessage {
  readonly id: number;
  readonly direction: "sent" | "received";
  readonly text: string;
  readonly expiresAt: number;
}

export function validSessionChatText(text: unknown): text is string {
  return typeof text === "string" && text.length <= SESSION_CHAT_LIMITS.messageLength &&
    text.trim().length > 0;
}

export function retainedSessionChatMessages(
  messages: readonly SessionChatMessage[],
  now: number,
): readonly SessionChatMessage[] {
  const kept = messages.filter(message => message.expiresAt > now);
  return kept.length === messages.length ? messages : kept;
}
