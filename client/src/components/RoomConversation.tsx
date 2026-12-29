import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { FormEvent } from "react";
import type { RoomConversationAccess, RoomText, RoomTextKind } from "../lib/room-conversation.ts";
import type { RoomMembership } from "../lib/room-gates.ts";
import { TEXT_SEND_LIMIT } from "../lib/text-send.ts";
import "./roomConversation.css";

const labels = {
  en: {
    title: "Room conversation", unavailable: "Room conversation unavailable",
    chat: "Chat", memo: "Shared memo", chatInput: "Chat message", memoInput: "Memo text",
    sendChat: "Send message", sendMemo: "Save memo", rejected: "Text was rejected",
    author: (viewer: number, generation: number) => `Viewer ${viewer}, registration ${generation}`,
  },
  ko: {
    title: "방 대화", unavailable: "방 대화를 사용할 수 없음",
    chat: "채팅", memo: "공유 메모", chatInput: "채팅 내용", memoInput: "메모 내용",
    sendChat: "메시지 보내기", sendMemo: "메모 저장", rejected: "텍스트 전송이 거부됨",
    author: (viewer: number, generation: number) => `시청자 ${viewer}, 등록 세대 ${generation}`,
  },
};

type Props = {
  conversation: RoomConversationAccess;
  membership: RoomMembership;
  language: keyof typeof labels;
};

export function RoomConversation({ conversation, membership, language }: Props) {
  const copy = labels[language];
  const title = useId();
  const chatForm = useRef<HTMLFormElement>(null);
  const memoForm = useRef<HTMLFormElement>(null);
  const [feedback, setFeedback] = useState<{ rejected: boolean }>();
  const snapshot = useSyncExternalStore(conversation.subscribe, () => conversation.read(membership));

  useLayoutEffect(() => {
    chatForm.current?.reset();
    memoForm.current?.reset();
    setFeedback(undefined);
  }, [conversation, membership]);

  function submit(event: FormEvent<HTMLFormElement>, kind: RoomTextKind) {
    event.preventDefault();
    const form = event.currentTarget;
    const input = form.elements.namedItem("text");
    const accepted = input instanceof HTMLTextAreaElement
      && conversation.write(membership, kind, input.value);
    if (accepted) form.reset();
    setFeedback({ rejected: !accepted });
  }

  function record(entry: RoomText) {
    return <>
      <strong>{copy.author(entry.viewer, entry.generation)}</strong>
      <p>{entry.text}</p>
    </>;
  }

  return (
    <section className="room-conversation" aria-labelledby={title} lang={language}>
      <h2 id={title}>{copy.title}</h2>
      {snapshot ? <>
        <h3>{copy.chat}</h3>
        <div role="log" aria-label={copy.chat}>
          <ol>{snapshot.chat.map(entry => <li key={entry.sequence}>{record(entry)}</li>)}</ol>
        </div>
        <form ref={chatForm} onSubmit={event => submit(event, "chat")}>
          <label>{copy.chatInput}<textarea name="text" required maxLength={TEXT_SEND_LIMIT} /></label>
          <button type="submit">{copy.sendChat}</button>
        </form>
        <h3>{copy.memo}</h3>
        <div role="region" aria-label={copy.memo} aria-live="polite">
          {snapshot.memo && record(snapshot.memo)}
        </div>
        <form ref={memoForm} onSubmit={event => submit(event, "memo")}>
          <label>{copy.memoInput}<textarea name="text" required maxLength={TEXT_SEND_LIMIT} /></label>
          <button type="submit">{copy.sendMemo}</button>
        </form>
        <p role="status">{feedback?.rejected ? copy.rejected : ""}</p>
      </> : <p role="status">{copy.unavailable}</p>}
    </section>
  );
}
