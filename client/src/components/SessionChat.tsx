import { Fragment, lazy, Suspense, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { SESSION_CHAT_LIMITS, validSessionChatText } from "../lib/session-chat-history";
import type { SessionChat as Chat } from "../lib/session-chat";
import "./sessionChat.css";

const SnippetCompose = import.meta.env.VITE_RETE_LOCAL_SNIPPETS === "1"
  ? lazy(() => import("./SessionChatComposer"))
  : null;

const labels = {
  en: {
    title: "Session chat", unavailable: "Chat is unavailable.", empty: "No messages yet.",
    message: "Message", send: "Send", clear: "Clear chat", failed: "Message could not be sent.",
    sent: "You", received: "Peer",
  },
  ko: {
    title: "세션 채팅", unavailable: "채팅을 사용할 수 없습니다.", empty: "메시지가 없습니다.",
    message: "메시지", send: "보내기", clear: "채팅 지우기", failed: "메시지를 보내지 못했습니다.",
    sent: "나", received: "상대방",
  },
};

export interface SessionChatComposeProps {
  readonly lang: keyof typeof labels;
  readonly value: string;
  readonly maxLength: number;
  readonly inputLabel: string;
  readonly sendLabel: string;
  readonly canSend: boolean;
  onChange(value: string): void;
  onSend(): void;
}

export interface SessionChatProps {
  readonly chat: Chat;
  readonly lang: keyof typeof labels;
  readonly renderCompose?: (props: SessionChatComposeProps) => ReactNode;
}

type RenderCompose = NonNullable<SessionChatProps["renderCompose"]>;

function acceptsDraft(value: string) {
  // In Unicode mode a valid surrogate pair matches as one code point.
  return value.length <= SESSION_CHAT_LIMITS.messageLength && !/[\uD800-\uDFFF]/u.test(value);
}

export default function SessionChat({ chat, lang, renderCompose }: SessionChatProps) {
  const headingId = useId();
  const snapshot = useSyncExternalStore(chat.subscribe, chat.getSnapshot, chat.getSnapshot);
  const history = useRef<HTMLDivElement>(null);
  const followHistory = useRef(true);
  const latestMessage = snapshot.messages.at(-1);
  useEffect(() => {
    if (!latestMessage) followHistory.current = true;
    const log = history.current;
    if (log && followHistory.current) log.scrollTop = log.scrollHeight;
  }, [chat, latestMessage, snapshot.generation]);
  const [owner, setOwner] = useState({ chat, revision: 0 });
  if (owner.chat !== chat) setOwner({ chat, revision: owner.revision + 1 });
  const copy = labels[lang];
  const scope = `${owner.revision}:${snapshot.generation}`;
  const renderDraft = (compose?: RenderCompose) => (
    <SessionChatDraft chat={chat} lang={lang} generation={snapshot.generation} renderCompose={compose} />
  );

  return (
    <section className="session-chat" aria-labelledby={headingId} lang={lang}
      onPasteCapture={event => {
        const field = event.target;
        if (!(field instanceof HTMLTextAreaElement)) return;
        const text = event.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n");
        const next = field.value.slice(0, field.selectionStart) + text + field.value.slice(field.selectionEnd);
        if (!acceptsDraft(next)) event.preventDefault();
      }}>
      <h2 id={headingId}>{copy.title}</h2>
      {snapshot.available ? <>
        <div className="session-chat__history" role="log" aria-label={copy.title} tabIndex={0}
          ref={history} onScroll={event => {
            const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
            followHistory.current = scrollHeight - scrollTop - clientHeight <= 8;
          }}>
          {snapshot.messages.length ? <ul>
            {snapshot.messages.map(message => <li key={message.id}>
              <strong>{copy[message.direction]}</strong>
              <p dir="auto">{message.text}</p>
            </li>)}
          </ul> : <p>{copy.empty}</p>}
        </div>
        <Fragment key={scope}>
          {SnippetCompose && !renderCompose ? (
            <Suspense fallback={null}><SnippetCompose renderDraft={renderDraft} /></Suspense>
          ) : renderDraft(renderCompose)}
        </Fragment>
      </> : <p role="status">{copy.unavailable}</p>}
    </section>
  );
}

function SessionChatDraft({ chat, lang, generation, renderCompose }:
  SessionChatProps & { generation: number }) {
  const [draft, setDraft] = useState({ value: "", failed: false });
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const copy = labels[lang];
  const isCurrent = () => {
    const live = chat.getSnapshot();
    return active.current && live.available && live.generation === generation;
  };
  const compose: SessionChatComposeProps = {
    lang,
    value: draft.value,
    maxLength: SESSION_CHAT_LIMITS.messageLength,
    inputLabel: copy.message,
    sendLabel: copy.send,
    canSend: validSessionChatText(draft.value),
    onChange(value) {
      if (isCurrent() && acceptsDraft(value)) setDraft({ value, failed: false });
    },
    onSend() {
      if (!compose.canSend || !isCurrent()) return;
      const sent = chat.send(draft.value);
      if (isCurrent()) setDraft(sent ? { value: "", failed: false } : { ...draft, failed: true });
    },
  };

  return <>
    {renderCompose ? renderCompose(compose) : (
      <form onSubmit={event => { event.preventDefault(); compose.onSend(); }}>
        <label>
          {compose.inputLabel}
          <textarea rows={3} value={compose.value} maxLength={compose.maxLength}
            onChange={event => compose.onChange(event.currentTarget.value)} />
        </label>
        <button type="submit" disabled={!compose.canSend}>{compose.sendLabel}</button>
      </form>
    )}
    <button type="button" onClick={() => { if (isCurrent()) chat.clear(); }}>{copy.clear}</button>
    {draft.failed && <p role="alert">{copy.failed}</p>}
  </>;
}
