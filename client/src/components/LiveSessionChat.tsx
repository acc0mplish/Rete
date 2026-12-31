import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import "./liveSessionChat.css";

const MAX_TEXT_BYTES = 1024;
const POLL_MS = 1000;

export interface LiveChatMessage {
  local: boolean;
  text: string;
}

export interface LiveChatSnapshot {
  state: "idle" | "invited" | "active";
  messages: readonly LiveChatMessage[];
}

export interface LiveChatBinding {
  getSnapshot(): LiveChatSnapshot;
  subscribe(fn: () => void): () => void;
  accept(): void;
  close(): void;
  /** Returns false when the chat could not accept the message; older bindings may return void. */
  send(text: string): boolean | void;
  /** Optional async send that resolves to whether the message was accepted. */
  sendConfirmed?(text: string): Promise<boolean>;
}

export interface LiveChatSession {
  id: string;
  liveChat?: LiveChatBinding | null;
}

export interface HostChatController {
  id: number;
  /** Canonical decimal session ID in 0..u64::MAX; takes precedence over the legacy numeric id. */
  chatSessionId?: string;
}

export interface LiveSessionChatProps {
  lang?: string;
  /** The active, live, non-view-only desktop session this app controls. */
  session?: LiveChatSession | null;
  /** Connected controllers of this machine, from the host state. */
  controllers?: readonly HostChatController[];
}

interface ChatStrings {
  title: string;
  inviteTitle: string;
  invited: string;
  accept: string;
  decline: string;
  close: string;
  placeholder: string;
  send: string;
  empty: string;
  inputLabel: string;
  messagesLabel: string;
  tooLong: string;
  sendFailed: string;
  actionFailed: string;
  hostChip: string;
  hostTitle: string;
  invite: string;
  inviteHint: string;
  chooseController: string;
  controller: string;
  waiting: string;
  cancel: string;
}

const EN: ChatStrings = {
  title: "Session chat",
  inviteTitle: "Chat invitation",
  invited: "The host invited you to a text-only chat for this session.",
  accept: "Accept",
  decline: "Decline",
  close: "Close",
  placeholder: "Type a message…",
  send: "Send",
  empty: "No messages yet.",
  inputLabel: "Message",
  messagesLabel: "Messages",
  tooLong: "Messages can be at most 1024 bytes (UTF-8).",
  sendFailed: "Couldn't send the message.",
  actionFailed: "The chat request failed. Please try again.",
  hostChip: "Chat invite",
  hostTitle: "Chat with a connected user",
  invite: "Invite",
  inviteHint: "Invite a connected user to a text-only chat for this desktop session.",
  chooseController: "User to invite",
  controller: "Connected user",
  waiting: "Invitation sent. Waiting for the user to accept…",
  cancel: "Cancel",
};

const KO: ChatStrings = {
  title: "세션 대화",
  inviteTitle: "대화 초대",
  invited: "호스트가 이 세션의 텍스트 대화에 초대했습니다.",
  accept: "수락",
  decline: "거절",
  close: "닫기",
  placeholder: "메시지 입력…",
  send: "보내기",
  empty: "아직 메시지가 없습니다.",
  inputLabel: "메시지",
  messagesLabel: "메시지 목록",
  tooLong: "메시지는 UTF-8 기준 1024바이트 이하여야 합니다.",
  sendFailed: "메시지를 보내지 못했습니다.",
  actionFailed: "대화 요청에 실패했습니다. 다시 시도해 주세요.",
  hostChip: "대화 초대",
  hostTitle: "연결된 사용자와 대화",
  invite: "초대",
  inviteHint: "연결된 사용자에게 이 데스크톱 세션의 텍스트 대화로 초대합니다.",
  chooseController: "초대할 사용자",
  controller: "연결된 사용자",
  waiting: "초대를 보냈습니다. 상대가 수락하기를 기다리는 중…",
  cancel: "취소",
};

function stringsFor(lang?: string): ChatStrings {
  return typeof lang === "string" && lang.toLowerCase().startsWith("en") ? EN : KO;
}

/** UTF-8 byte length without allocating. Lone surrogates count as the 3-byte replacement char. */
function utf8Bytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

// ── Controller side: bound to the active RemoteSession.liveChat ──

const IDLE_SNAPSHOT: LiveChatSnapshot = { state: "idle", messages: [] };

function useLiveChat(binding: LiveChatBinding | null | undefined): LiveChatSnapshot {
  const stableRef = useRef<LiveChatSnapshot>(IDLE_SNAPSHOT);
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!binding) return () => {};
      try {
        const off = binding.subscribe(notify);
        return () => {
          try {
            off();
          } catch {
            // The session was disposed while unsubscribing.
          }
        };
      } catch {
        return () => {};
      }
    },
    [binding],
  );
  const getSnapshot = useCallback(() => {
    let next: LiveChatSnapshot = IDLE_SNAPSHOT;
    if (binding) {
      try {
        const raw = binding.getSnapshot();
        if (raw && (raw.state === "idle" || raw.state === "invited" || raw.state === "active")) {
          const messages = raw.state === "idle" || !Array.isArray(raw.messages)
            ? []
            : raw.messages.map((m) => ({ local: m?.local === true, text: typeof m?.text === "string" ? m.text : "" }));
          next = { state: raw.state, messages };
        }
      } catch {
        next = IDLE_SNAPSHOT;
      }
    }
    const prev = stableRef.current;
    if (
      prev.state === next.state &&
      prev.messages.length === next.messages.length &&
      prev.messages.every((m, i) => m.local === next.messages[i].local && m.text === next.messages[i].text)
    ) return prev;
    stableRef.current = next;
    return next;
  }, [binding]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function ChatMessages({ t, messages }: { t: ChatStrings; messages: readonly LiveChatMessage[] }) {
  const listRef = useRef<HTMLDivElement>(null);
  const count = messages.length;
  const last = count > 0 ? messages[count - 1].text : "";
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [count, last]);
  return (
    <div ref={listRef} className="live-chat__messages" role="log" aria-label={t.messagesLabel} aria-live="polite">
      {count === 0
        ? <p className="live-chat__empty">{t.empty}</p>
        : messages.map((m, i) => (
            <div key={i} className={`live-chat__msg${m.local ? " live-chat__msg--local" : ""}`}>{m.text}</div>
          ))}
    </div>
  );
}

function Composer({
  t,
  draft,
  onDraft,
  onSend,
  busy,
}: {
  t: ChatStrings;
  draft: string;
  onDraft: (text: string) => void;
  onSend: () => void;
  busy: boolean;
}) {
  const trimmed = draft.trim();
  const bytes = utf8Bytes(trimmed);
  const over = bytes > MAX_TEXT_BYTES;
  const canSend = trimmed.length > 0 && !over && !busy;
  return (
    <div className="live-chat__composer-wrap">
      <div className="live-chat__composer">
        <textarea
          className="live-chat__input"
          rows={1}
          value={draft}
          onChange={(e) => onDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              if (canSend) onSend();
            }
          }}
          placeholder={t.placeholder}
          aria-label={t.inputLabel}
          maxLength={MAX_TEXT_BYTES}
          autoComplete="off"
          spellCheck={false}
        />
        <button
          type="button"
          className="live-chat__button live-chat__button--primary"
          onClick={() => { if (canSend) onSend(); }}
          disabled={!canSend}
        >
          {t.send}
        </button>
      </div>
      {over && <p className="live-chat__error" role="alert">{t.tooLong}</p>}
    </div>
  );
}

function ControllerChat({ session, t }: { session: LiveChatSession; t: ChatStrings }) {
  const binding = session.liveChat;
  const snap = useLiveChat(binding);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const state = snap.state;
  const lifeRef = useRef(0);
  const busyRef = useRef(false);
  const epochRef = useRef<{ id: string; state: LiveChatSnapshot["state"]; binding: LiveChatBinding | null | undefined }>({
    id: session.id,
    state,
    binding,
  });

  // Invalidate in-flight sends as soon as the chat, binding, or state changes,
  // before a stale completion can touch the next epoch's draft or errors.
  if (epochRef.current.id !== session.id || epochRef.current.state !== state || epochRef.current.binding !== binding) {
    epochRef.current = { id: session.id, state, binding };
    lifeRef.current++;
  }

  // A different session (or the same session going idle) starts clean.
  useEffect(() => {
    lifeRef.current++;
    busyRef.current = false;
    setDraft("");
    setError(null);
    setBusy(false);
    return () => {
      lifeRef.current++;
    };
  }, [state, session.id, binding]);

  if (!binding || state === "idle") return null;

  const accept = () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      binding.accept();
    } catch {
      setBusy(false);
      setError(t.actionFailed);
    }
  };
  const close = () => {
    // Any in-flight send belongs to the chat being closed.
    lifeRef.current++;
    busyRef.current = false;
    setBusy(false);
    setError(null);
    try {
      binding.close();
    } catch {
      setError(t.actionFailed);
    }
  };
  const send = () => {
    const text = draft.trim();
    if (!text || utf8Bytes(text) > MAX_TEXT_BYTES || busyRef.current) return;
    const sentDraft = draft;
    const confirmed = binding.sendConfirmed;
    if (typeof confirmed === "function") {
      busyRef.current = true;
      setBusy(true);
      setError(null);
      const epoch = lifeRef.current;
      let pending: Promise<boolean>;
      try {
        pending = Promise.resolve(confirmed.call(binding, text));
      } catch {
        if (lifeRef.current === epoch) {
          busyRef.current = false;
          setBusy(false);
          setError(t.sendFailed);
        }
        return;
      }
      pending.then(
        (accepted) => {
          if (lifeRef.current !== epoch) return;
          busyRef.current = false;
          setBusy(false);
          if (!accepted) {
            setError(t.sendFailed);
            return;
          }
          setError(null);
          setDraft((prev) => (prev === sentDraft ? "" : prev));
        },
        () => {
          if (lifeRef.current !== epoch) return;
          busyRef.current = false;
          setBusy(false);
          setError(t.sendFailed);
        },
      );
      return;
    }
    try {
      const accepted: unknown = binding.send(text);
      if (accepted === false) {
        setError(t.sendFailed);
        return;
      }
      setDraft((prev) => (prev === sentDraft ? "" : prev));
      setError(null);
    } catch {
      setError(t.sendFailed);
    }
  };

  if (state === "invited") {
    return (
      <div className="live-chat">
        <div className="live-chat__panel" role="dialog" aria-label={t.inviteTitle}>
          <div className="live-chat__head">
            <span className="live-chat__title">{t.inviteTitle}</span>
          </div>
          <div className="live-chat__body">
            <p className="live-chat__hint">{t.invited}</p>
            {error && <p className="live-chat__error" role="alert">{error}</p>}
            <div className="live-chat__actions">
              <button type="button" className="live-chat__button" onClick={close} disabled={busy}>
                {t.decline}
              </button>
              <button type="button" className="live-chat__button live-chat__button--primary" onClick={accept} disabled={busy}>
                {t.accept}
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="live-chat">
      <div className="live-chat__panel" role="dialog" aria-label={t.title}>
        <div className="live-chat__head">
          <span className="live-chat__title">{t.title}</span>
          <button type="button" className="live-chat__close" aria-label={t.close} onClick={close}>×</button>
        </div>
        <ChatMessages t={t} messages={snap.messages} />
        {error && <p className="live-chat__error" role="alert">{error}</p>}
        <Composer t={t} draft={draft} onDraft={setDraft} onSend={send} busy={busy} />
      </div>
    </div>
  );
}

// ── Host side: polls only this process through the native session_chat command ──

type HostChatState = "idle" | "waiting" | "active";
type HostChatAction = "read" | "invite" | "send" | "close";

interface HostChatReply {
  state: HostChatState;
  epoch: string | null;
  messages: { local: boolean; text: string }[];
}

interface HostInvokeArgs {
  sessionId: string;
  action: HostChatAction;
  epoch: string | null;
  text: string | null;
}

function invokeSessionChat(args: HostInvokeArgs): Promise<unknown> {
  return invoke<unknown>("session_chat", { ...args });
}

function parseHostReply(value: unknown): HostChatReply | null {
  if (!value || typeof value !== "object") return null;
  const v = value as { state?: unknown; epoch?: unknown; messages?: unknown };
  if (v.state !== "idle" && v.state !== "waiting" && v.state !== "active") return null;
  if (v.epoch !== null && typeof v.epoch !== "string") return null;
  if (!Array.isArray(v.messages)) return null;
  const messages: { local: boolean; text: string }[] = [];
  for (const item of v.messages) {
    if (!item || typeof item !== "object") return null;
    const m = item as { local?: unknown; text?: unknown };
    if (typeof m.local !== "boolean" || typeof m.text !== "string") return null;
    messages.push({ local: m.local, text: m.text });
  }
  return { state: v.state, epoch: v.epoch, messages: v.state === "idle" ? [] : messages };
}

const U64_MAX_DECIMAL = "18446744073709551615";
const CANONICAL_DECIMAL_RE = /^(0|[1-9][0-9]*)$/;

/** Canonical chat ID from the supplied string, or from the legacy numeric id only when it is absent. */
function resolveHostChatId(controller: HostChatController): string | null {
  const supplied = (controller as HostChatController & { chatSessionId?: unknown }).chatSessionId;
  if (supplied !== undefined) {
    if (typeof supplied !== "string" || !CANONICAL_DECIMAL_RE.test(supplied)) return null;
    if (supplied.length > U64_MAX_DECIMAL.length) return null;
    if (supplied.length === U64_MAX_DECIMAL.length && supplied > U64_MAX_DECIMAL) return null;
    return supplied;
  }
  if (typeof controller.id !== "number" || !Number.isSafeInteger(controller.id) || controller.id < 0) return null;
  return String(controller.id);
}

function isInvitableController(controller: HostChatController): boolean {
  if (resolveHostChatId(controller) === null) return false;
  const c = controller as HostChatController & {
    viewOnly?: unknown;
    mode?: unknown;
    kind?: unknown;
    appMode?: unknown;
  };
  if (c.viewOnly === true || c.appMode === true) return false;
  if (c.mode === "viewOnly" || c.mode === "app" || c.mode === "terminal") return false;
  if (c.kind === "app" || c.kind === "terminal") return false;
  return true;
}

type HostChatCandidate = HostChatController & { chatId: string };

function toHostChatCandidate(controller: HostChatController): HostChatCandidate | null {
  if (!isInvitableController(controller)) return null;
  const chatId = resolveHostChatId(controller);
  if (chatId === null) return null;
  return { ...controller, chatId };
}

function controllerLabel(controller: HostChatController, index: number, t: ChatStrings): string {
  const c = controller as HostChatController & { name?: unknown; deviceName?: unknown };
  const name = typeof c.name === "string" && c.name.trim()
    ? c.name.trim()
    : typeof c.deviceName === "string" && c.deviceName.trim()
      ? c.deviceName.trim()
      : null;
  return name ?? `${t.controller} ${index + 1}`;
}

const HOST_READ_RETRY_BASE_MS = 500;
const HOST_READ_RETRY_MAX_MS = 8000;
const HOST_READ_MAX_ATTEMPTS = 4;

function hostErrorText(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const message = (err as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return "";
}

/** Missing/unsupported commands will not start working by polling again. */
function isPermanentHostError(err: unknown): boolean {
  const text = hostErrorText(err).toLowerCase();
  if (!text) return false;
  return (
    text.includes("unknown command") ||
    text.includes("unsupported") ||
    text.includes("not supported") ||
    text.includes("not implemented") ||
    text.includes("no such command") ||
    text.includes("invalid command") ||
    /command\s+.*not found/.test(text) ||
    (text.includes("session_chat") && text.includes("not found"))
  );
}

function hostReadRetryDelayMs(failures: number): number {
  return Math.min(HOST_READ_RETRY_BASE_MS * 2 ** Math.max(0, failures - 1), HOST_READ_RETRY_MAX_MS);
}

function HostChat({ controllers, t }: { controllers: readonly HostChatController[]; t: ChatStrings }) {
  const eligible: HostChatCandidate[] = [];
  for (const controller of controllers) {
    const candidate = toHostChatCandidate(controller);
    if (candidate !== null) eligible.push(candidate);
  }
  const [pickedChatId, setPickedChatId] = useState<string | null>(null);
  const [unavailableChatIds, setUnavailableChatIds] = useState<ReadonlySet<string>>(() => new Set<string>());
  const pickedEligible = pickedChatId !== null && eligible.some((c) => c.chatId === pickedChatId) ? pickedChatId : null;
  const availableEligible = eligible.filter((c) => !unavailableChatIds.has(c.chatId));
  const selectedChatId = ((): string | null => {
    if (pickedEligible !== null && !unavailableChatIds.has(pickedEligible)) return pickedEligible;
    if (availableEligible.length > 0) return availableEligible[0].chatId;
    if (pickedEligible !== null) return pickedEligible;
    return eligible[0]?.chatId ?? null;
  })();
  const selectedAvailable = selectedChatId !== null && !unavailableChatIds.has(selectedChatId);
  const selectedRef = useRef<string | null>(selectedChatId);
  selectedRef.current = selectedChatId;

  const [chat, setChat] = useState<{ chatId: string; data: HostChatReply } | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const genRef = useRef(0);
  const actionRevRef = useRef(0);
  const seqRef = useRef(0);
  const appliedSeqRef = useRef(0);
  const busyRef = useRef(false);

  // Forget unavailable markers for controllers that were disconnected, so a
  // later reconnection gets a fresh bounded attempt.
  useEffect(() => {
    const present = new Set<string>();
    for (const c of controllers) {
      const chatId = resolveHostChatId(c);
      if (chatId !== null) present.add(chatId);
    }
    setUnavailableChatIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      prev.forEach((chatId) => {
        if (present.has(chatId)) next.add(chatId);
        else changed = true;
      });
      return changed ? next : prev;
    });
  }, [controllers]);

  const markUnavailable = useCallback((chatId: string) => {
    genRef.current++;
    actionRevRef.current++;
    busyRef.current = false;
    setBusy(false);
    setUnavailableChatIds((prev) => {
      if (prev.has(chatId)) return prev;
      const next = new Set<string>();
      prev.forEach((v) => next.add(v));
      next.add(chatId);
      return next;
    });
    setChat((prev) => (prev && prev.chatId === chatId ? null : prev));
    setDraft("");
    setError(null);
  }, []);

  // Selecting another connected user, or losing the last one, wipes the previous history at once.
  useEffect(() => {
    genRef.current++;
    actionRevRef.current++;
    busyRef.current = false;
    setBusy(false);
    setChat((prev) => (prev && prev.chatId === selectedChatId ? prev : null));
    setDraft("");
    setError(null);
    if (selectedChatId === null) setExpanded(false);
  }, [selectedChatId]);

  useEffect(() => {
    if (selectedChatId === null || !selectedAvailable) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const gen = ++genRef.current;
    const id = selectedChatId;

    function schedule(delay: number, failures: number) {
      if (stopped) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        poll(failures);
      }, delay);
    }

    function loseEvidence() {
      setChat((prev) => (prev && prev.chatId === id ? null : prev));
      setDraft("");
    }

    function poll(failures: number) {
      if (stopped) return;
      if (busyRef.current) {
        // Never race a poll against an action's newer response.
        schedule(POLL_MS, failures);
        return;
      }
      const rev = actionRevRef.current;
      const seq = ++seqRef.current;
      void invokeSessionChat({ sessionId: id, action: "read", epoch: null, text: null }).then(
        (value) => {
          if (stopped || genRef.current !== gen || selectedRef.current !== id) return;
          if (rev !== actionRevRef.current) {
            schedule(POLL_MS, 0);
            return;
          }
          if (seq <= appliedSeqRef.current) {
            schedule(POLL_MS, 0);
            return;
          }
          const next = parseHostReply(value);
          if (!next) {
            markUnavailable(id);
            return;
          }
          appliedSeqRef.current = seq;
          setChat({ chatId: id, data: next });
          if (next.state === "idle") setDraft("");
          schedule(POLL_MS, 0);
        },
        (err) => {
          if (stopped || genRef.current !== gen || selectedRef.current !== id) return;
          if (rev !== actionRevRef.current) {
            schedule(POLL_MS, 0);
            return;
          }
          if (isPermanentHostError(err)) {
            markUnavailable(id);
            return;
          }
          // The conversation state is no longer known: drop stale messages and draft.
          loseEvidence();
          const nextFailures = failures + 1;
          if (nextFailures >= HOST_READ_MAX_ATTEMPTS) {
            markUnavailable(id);
            return;
          }
          schedule(hostReadRetryDelayMs(nextFailures), nextFailures);
        },
      );
    }

    poll(0);
    return () => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      genRef.current++;
    };
  }, [selectedChatId, selectedAvailable, markUnavailable]);

  const runAction = useCallback(
    (action: "invite" | "send" | "close", epoch: string | null, text: string | null, clearDraft: boolean) => {
      if (selectedChatId === null || !selectedAvailable || busyRef.current) return;
      const id = selectedChatId;
      const gen = genRef.current;
      const rev = ++actionRevRef.current;
      const seq = ++seqRef.current;
      busyRef.current = true;
      setBusy(true);
      setError(null);
      void invokeSessionChat({ sessionId: id, action, epoch, text }).then(
        (value) => {
          if (genRef.current !== gen || selectedRef.current !== id) return;
          if (rev !== actionRevRef.current) return;
          if (seq <= appliedSeqRef.current) return;
          const next = parseHostReply(value);
          if (!next) {
            markUnavailable(id);
            return;
          }
          appliedSeqRef.current = seq;
          setChat({ chatId: id, data: next });
          if (clearDraft || next.state === "idle") setDraft("");
        },
        (err) => {
          if (genRef.current !== gen || selectedRef.current !== id) return;
          if (rev !== actionRevRef.current) return;
          if (isPermanentHostError(err)) {
            markUnavailable(id);
            return;
          }
          setError(t.actionFailed);
        },
      ).finally(() => {
        if (genRef.current !== gen || selectedRef.current !== id) return;
        if (rev !== actionRevRef.current) return;
        busyRef.current = false;
        setBusy(false);
      });
    },
    [selectedChatId, selectedAvailable, markUnavailable, t],
  );

  const data = chat && chat.chatId === selectedChatId ? chat.data : null;
  if (selectedChatId === null || !selectedAvailable || data === null) return null;

  const selectedIndex = Math.max(0, eligible.findIndex((c) => c.chatId === selectedChatId));
  const current = eligible[selectedIndex] ?? { id: 0, chatId: selectedChatId };
  const state = data.state;

  if (state === "idle" && !expanded) {
    return (
      <div className="live-chat live-chat--chip">
        <button
          type="button"
          className="live-chat__chip"
          aria-expanded={false}
          onClick={() => setExpanded(true)}
        >
          <span className="live-chat__dot" aria-hidden="true" />
          <span>{t.hostChip}</span>
          {availableEligible.length > 1 && <span className="live-chat__badge">{availableEligible.length}</span>}
        </button>
      </div>
    );
  }

  return (
    <div className="live-chat">
      <div className="live-chat__panel" role="dialog" aria-label={t.hostTitle}>
        <div className="live-chat__head">
          <span className="live-chat__title">{state === "active" ? t.title : t.hostTitle}</span>
          {state === "idle"
            ? <button type="button" className="live-chat__close" aria-label={t.close} onClick={() => setExpanded(false)}>×</button>
            : state === "active"
              ? (
                <button
                  type="button"
                  className="live-chat__close"
                  aria-label={t.close}
                  onClick={() => runAction("close", data.epoch, null, false)}
                  disabled={busy}
                >
                  ×
                </button>
              )
              : null}
        </div>

        {state === "idle" && (
          <div className="live-chat__body">
            <p className="live-chat__hint">{t.inviteHint}</p>
            {eligible.length > 1
              ? (
                <label className="live-chat__field">
                  <span className="live-chat__field-label">{t.chooseController}</span>
                  <select
                    className="live-chat__select"
                    value={selectedChatId}
                    onChange={(e) => {
                      const chatId = e.target.value;
                      if (availableEligible.some((c) => c.chatId === chatId)) setPickedChatId(chatId);
                    }}
                  >
                    {availableEligible.map((c, i) => (
                      <option key={c.chatId} value={c.chatId}>{controllerLabel(c, i, t)}</option>
                    ))}
                  </select>
                </label>
              )
              : <p className="live-chat__target">{controllerLabel(current, selectedIndex, t)}</p>}
            {error && <p className="live-chat__error" role="alert">{error}</p>}
            <div className="live-chat__actions">
              <button
                type="button"
                className="live-chat__button live-chat__button--primary"
                onClick={() => runAction("invite", null, null, false)}
                disabled={busy}
              >
                {t.invite}
              </button>
            </div>
          </div>
        )}

        {state === "waiting" && (
          <div className="live-chat__body">
            <p className="live-chat__target">{controllerLabel(current, selectedIndex, t)}</p>
            <p className="live-chat__hint" role="status">{t.waiting}</p>
            {error && <p className="live-chat__error" role="alert">{error}</p>}
            <div className="live-chat__actions">
              <button
                type="button"
                className="live-chat__button"
                onClick={() => runAction("close", data.epoch, null, false)}
                disabled={busy}
              >
                {t.cancel}
              </button>
            </div>
          </div>
        )}

        {state === "active" && (
          <>
            <ChatMessages t={t} messages={data.messages} />
            {error && <p className="live-chat__error" role="alert">{error}</p>}
            <Composer
              t={t}
              draft={draft}
              onDraft={setDraft}
              onSend={() => runAction("send", data.epoch, draft.trim(), true)}
              busy={busy}
            />
          </>
        )}
      </div>
    </div>
  );
}

export function LiveSessionChat({ lang, session, controllers = [] }: LiveSessionChatProps) {
  const t = stringsFor(lang);
  if (session) return <ControllerChat key={session.id} session={session} t={t} />;
  return <HostChat key="host" controllers={controllers} t={t} />;
}

export default LiveSessionChat;
