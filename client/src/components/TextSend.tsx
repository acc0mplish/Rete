import { useCallback, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type RefObject } from "react";
import { useLang } from "../lib/i18n";
import { store, useStore } from "../lib/store";
import { typedTextState } from "../lib/text-send";
import { Popover } from "./Popover";
import "./textSend.css";

const copy = {
  en: { open: "Type text", field: "Text to type on the remote desktop", send: "Type on remote desktop",
    tooLong: "Text too long. Limit: 16,384 UTF-16 units.", malformed: "Invalid Unicode text.",
    close: "Close", failed: "The text could not be queued." },
  ko: { open: "텍스트 입력", field: "원격 데스크톱에 입력할 텍스트", send: "원격 데스크톱에 입력",
    tooLong: "최대 16,384 UTF-16 단위까지 입력하세요.", malformed: "올바르지 않은 유니코드입니다.",
    close: "닫기", failed: "입력을 대기열에 추가하지 못했습니다." },
};

// WebKit can blur the field with no related target before the button receives its click.
function keepDialogFocus(event: MouseEvent<HTMLButtonElement>) {
  if (event.button === 0) event.preventDefault();
}

export default function TextSend({ toolbar }: { toolbar: RefObject<HTMLElement | null> }) {
  const lang = useLang() === "ko" ? "ko" : "en";
  const labels = copy[lang];
  const session = useStore((st) => {
    const active = st.sessions.find((entry) => entry.id === st.view);
    return active?.kind === "desktop" ? active : null;
  });
  const button = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const draft = useRef<{ session: typeof session; connection: number } | null>(null);
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<ReturnType<typeof typedTextState>>("empty");
  const error = state === "tooLong" || state === "malformed" ? labels[state] : null;
  const [composing, setComposing] = useState(false);
  const composition = useRef(false);
  const [failed, setFailed] = useState(false);
  const id = useId();

  const close = useCallback(() => {
    draft.current = null;
    composition.current = false;
    if (field.current) field.current.value = "";
    setOpen(false);
    setState("empty");
    setComposing(false);
    setFailed(false);
  }, []);
  const snapshot = useCallback(() => toolbar.current
    ? session?.typedTextConnection(toolbar.current) ?? null
    : null, [session, toolbar]);
  const subscribe = useCallback((notify: () => void) => {
    const refresh = () => {
      const ticket = draft.current;
      if (ticket && (ticket.session !== session || ticket.connection !== snapshot())) close();
      notify();
    };
    const blur = () => {
      close();
      notify();
    };
    const offSession = session?.subscribe(refresh);
    const offStore = store.subscribe(refresh);
    const doc = toolbar.current?.ownerDocument;
    const win = doc?.defaultView;
    win?.addEventListener("focus", refresh);
    win?.addEventListener("blur", blur);
    win?.addEventListener("pagehide", close);
    doc?.addEventListener("visibilitychange", refresh);
    return () => {
      offSession?.();
      offStore();
      win?.removeEventListener("focus", refresh);
      win?.removeEventListener("blur", blur);
      win?.removeEventListener("pagehide", close);
      doc?.removeEventListener("visibilitychange", refresh);
    };
  }, [close, session, snapshot, toolbar]);
  const connection = useSyncExternalStore(subscribe, snapshot);
  const visible = open && draft.current?.session === session && draft.current?.connection === connection;

  useLayoutEffect(() => {
    if (!visible) {
      if (draft.current) close();
      return;
    }
    const input = field.current;
    input?.focus({ preventScroll: true });
    return () => { if (input) input.value = ""; };
  }, [close, visible]);

  if (connection === null) return null;

  const dismiss = () => {
    close();
    button.current?.focus({ preventScroll: true });
  };
  const submit = () => {
    const input = field.current;
    const ticket = draft.current;
    const bar = toolbar.current;
    if (!input || !ticket || !bar || !session || composition.current) return;
    const text = input.value;
    const current = typedTextState(text);
    if (current !== "valid") {
      setState(current);
      return;
    }
    close();
    if (ticket.session !== session || snapshot() !== ticket.connection) return;
    setFailed(!session.sendTypedText(bar, ticket.connection, text));
    button.current?.focus({ preventScroll: true });
  };

  return (
    <div className="menu-anchor text-send" lang={lang} data-tauri-drag-region="false">
      <button ref={button} type="button" className="tb-btn" aria-haspopup="dialog"
        aria-expanded={visible} aria-controls={visible ? id : undefined} onClick={() => {
          if (visible) return dismiss();
          const current = snapshot();
          if (current === null) return;
          draft.current = { session, connection: current };
          setFailed(false);
          setOpen(true);
        }}>{labels.open}</button>
      {failed && <span className="text-send-status" role="status">{labels.failed}</span>}
      {visible && (
        <Popover className="text-send-popover" onClose={close}>
          <section role="dialog" id={id} aria-label={labels.open} onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Escape" && !composition.current && !event.nativeEvent.isComposing) {
              event.preventDefault();
              dismiss();
            }
          }} onKeyUp={(event) => event.stopPropagation()}
          onBlur={(event) => {
            if (event.relatedTarget !== button.current && !event.currentTarget.contains(event.relatedTarget)) close();
          }}>
            <label htmlFor={`${id}-field`}>{labels.field}</label>
            <textarea ref={field} id={`${id}-field`} rows={5}
              aria-invalid={!!error} aria-describedby={error ? `${id}-error` : undefined}
              autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
              onDrop={(event) => event.preventDefault()}
              onChange={(event) => setState(typedTextState(event.currentTarget.value))}
              onCompositionStart={() => { composition.current = true; setComposing(true); }}
              onCompositionEnd={(event) => {
                composition.current = false;
                setComposing(false);
                setState(typedTextState(event.currentTarget.value));
              }} />
            {error && <span id={`${id}-error`} role="alert">{error}</span>}
            <div className="text-send-actions">
              <button type="button" className="tb-btn" onMouseDown={keepDialogFocus}
                onClick={dismiss}>{labels.close}</button>
              <button type="button" className="tb-btn on" disabled={state !== "valid" || composing}
                onMouseDown={keepDialogFocus}
                onClick={(event) => { if (event.nativeEvent.isTrusted) submit(); }}>{labels.send}</button>
            </div>
          </section>
        </Popover>
      )}
    </div>
  );
}
