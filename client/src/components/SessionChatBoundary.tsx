import { lazy, Suspense } from "react";
import { loadSessionChatEntry } from "../modules/session-chat-entry";
import type { SessionChatProps } from "./SessionChat";

const Entry = loadSessionChatEntry && lazy(loadSessionChatEntry);

export default function SessionChatBoundary(props: SessionChatProps) {
  return Entry && (
    <Suspense fallback={null}>
      <Entry {...props} />
    </Suspense>
  );
}
