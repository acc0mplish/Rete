import { allowsSessionChat, matchesSessionChatPeers } from "./session-chat-policy.ts";
import type { SessionChatAccess, SessionChatIdentity } from "./session-chat-policy.ts";
import { retainedSessionChatMessages, SESSION_CHAT_LIMITS, validSessionChatText } from "./session-chat-history.ts";
import type { SessionChatMessage } from "./session-chat-history.ts";

export interface SessionChatReceiver {
  readonly identity: SessionChatIdentity;
  allowed(): boolean;
  receive(text: string): boolean;
  refresh(pending?: Array<() => void>): void;
}

export interface SessionChatEndpoint {
  attach(receiver: SessionChatReceiver): () => void;
  ready(): boolean;
  send(text: string): boolean;
  refresh(): void;
}

export function createMemorySessionChatPair(): readonly [SessionChatEndpoint, SessionChatEndpoint] {
  const receivers: [SessionChatReceiver?, SessionChatReceiver?] = [];
  const refreshPair = (detached?: SessionChatReceiver) => {
    const pending: Array<() => void> = [];
    detached?.refresh(pending);
    receivers[0]?.refresh(pending);
    receivers[1]?.refresh(pending);
    for (const notify of pending) notify();
  };
  const ready = () => {
    const [first, second] = receivers;
    return !!first && !!second && first.allowed() && second.allowed() &&
      matchesSessionChatPeers(first.identity, second.identity);
  };
  const endpoint = (side: 0 | 1, peer: 0 | 1): SessionChatEndpoint => ({
    attach(receiver) {
      if (receivers[side]) throw new Error("Chat endpoint already attached");
      receivers[side] = receiver;
      refreshPair();
      return () => {
        if (receivers[side] !== receiver) return;
        receivers[side] = undefined;
        refreshPair(receiver);
      };
    },
    ready,
    send(text) {
      return ready() && validSessionChatText(text) && receivers[peer]?.receive(text) === true;
    },
    refresh: () => refreshPair(),
  });
  return [endpoint(0, 1), endpoint(1, 0)];
}

export interface SessionChatSnapshot {
  readonly available: boolean;
  readonly generation: number;
  readonly messages: readonly SessionChatMessage[];
}

export function createSessionChat(
  identity: SessionChatIdentity,
  initialAccess: SessionChatAccess,
  endpoint: SessionChatEndpoint,
  now: () => number = () => performance.now(),
) {
  let allowed = allowsSessionChat(initialAccess);
  let ended = false;
  let nextId = 0;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const audit = { sent: 0, received: 0, rejected: 0, cleared: 0 };
  let snapshot: SessionChatSnapshot = { available: false, generation: 0, messages: [] };

  function schedule(time: number) {
    clearTimeout(expiry);
    expiry = undefined;
    const oldest = snapshot.messages[0];
    if (oldest) expiry = setTimeout(refresh, Math.max(1, oldest.expiresAt - time));
  }

  function notify() {
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue;
      try {
        listener();
      } catch {
        // A failed observer must not interrupt other subscribers or peer cleanup.
      }
    }
  }

  function publish(next: SessionChatSnapshot, time: number, pending?: Array<() => void>) {
    snapshot = next;
    schedule(time);
    if (pending) pending.push(notify);
    else notify();
  }

  function refreshState(pending?: Array<() => void>) {
    const available = !ended && allowed && endpoint.ready();
    const time = now();
    const messages = available
      ? retainedSessionChatMessages(snapshot.messages, time)
      : [];
    if (available === snapshot.available &&
        (messages === snapshot.messages || (!messages.length && !snapshot.messages.length))) {
      schedule(time);
      return;
    }
    publish({
      available,
      messages,
      generation: snapshot.generation + Number(available !== snapshot.available),
    }, time, pending);
  }

  function refresh() { refreshState(); }

  function append(direction: SessionChatMessage["direction"], text: string) {
    const time = now();
    const messages = retainedSessionChatMessages(snapshot.messages, time);
    audit[direction]++;
    publish({ ...snapshot, messages: [...messages.slice(-(SESSION_CHAT_LIMITS.messages - 1)), {
      id: ++nextId, direction, text, expiresAt: time + SESSION_CHAT_LIMITS.retentionMs,
    }] }, time);
  }

  const detach = endpoint.attach({
    identity: Object.freeze({ ...identity }),
    allowed: () => allowed && !ended,
    refresh: refreshState,
    get receive() {
      // Capture this callback when accepting a delivery event, before any delay.
      const generation = snapshot.generation;
      return (text: string) => {
        if (!snapshot.available || snapshot.generation !== generation ||
            ended || !allowed || !endpoint.ready() || !validSessionChatText(text)) return false;
        append("received", text);
        return true;
      };
    },
  });

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    send(text: string): boolean {
      const generation = snapshot.generation;
      let delivered = false;
      if (snapshot.available && validSessionChatText(text)) {
        try {
          delivered = endpoint.send(text) === true;
        } catch {
          delivered = false;
        }
      }
      if (!delivered) {
        audit.rejected++;
        return false;
      }
      if (snapshot.available && snapshot.generation === generation) append("sent", text);
      else audit.sent++;
      return true;
    },
    setAccess(access: SessionChatAccess) {
      if (ended) return;
      allowed = allowsSessionChat(access);
      endpoint.refresh();
      refresh();
    },
    clear() {
      audit.cleared++;
      publish({ ...snapshot, generation: snapshot.generation + 1, messages: [] }, now());
    },
    close() {
      if (ended) return;
      ended = true;
      detach();
      refresh();
    },
    refresh,
    getAuditCounts: () => ({ ...audit }),
  };
}

export type SessionChat = ReturnType<typeof createSessionChat>;
