import { useSyncExternalStore } from "react";
import SessionChat from "../../components/SessionChat";
import type { SessionChatProps } from "../../components/SessionChat";

export { createLocalSessionChatRuntime, createLocalSessionChatPortRuntime } from "../../lib/session-chat-runtime";

export default function SessionChatEntry(props: SessionChatProps) {
  const { chat } = props;
  const { available } = useSyncExternalStore(chat.subscribe, chat.getSnapshot, chat.getSnapshot);
  return available ? <SessionChat {...props} /> : null;
}
