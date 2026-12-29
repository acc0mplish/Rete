import { useSyncExternalStore } from "react";
import type { Lang } from "../lib/i18n";
import type { SessionChatLiveBinding } from "../lib/session-chat-surface";
import SessionChat from "./SessionChat";
import "./sessionChatHost.css";

const unavailable = {
  en: "Chat is unavailable.",
  ko: "채팅을 사용할 수 없습니다.",
};

export default function SessionChatHost({ binding, lang }: {
  binding: SessionChatLiveBinding;
  lang: Lang;
}) {
  const snapshot = useSyncExternalStore(binding.subscribe, binding.getSnapshot, binding.getSnapshot);
  if (snapshot.state === "hidden") return null;
  return (
    <div className="session-chat-host" lang={lang}>
      {snapshot.state === "live"
        ? <SessionChat key={snapshot.revision} chat={snapshot.chat} lang={lang} />
        : <p className="session-chat" role="status">{unavailable[lang]}</p>}
    </div>
  );
}
