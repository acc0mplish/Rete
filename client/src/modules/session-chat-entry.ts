// Keep the import behind a compile-time condition so disabled builds emit no chat chunk.
export const loadSessionChatEntry = import.meta.env.VITE_RETE_SESSION_CHAT === "1"
  ? () => import("./entries/session-chat")
  : null;
