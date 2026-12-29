import { takePresentation } from "./room-text-approval.ts";
import type { RoomTextHostMessage } from "./room-text-channel.ts";
import type { RoomConversationAccess, RoomConversationSnapshot, RoomTextKind } from "./room-conversation.ts";
import type { RoomMembership } from "./room-gates.ts";
import { validTypedText } from "./text-send.ts";

export function connectRoomTextPeer(port: MessagePort, present = takePresentation(port)) {
  let membership: RoomMembership | undefined;
  let snapshot: RoomConversationSnapshot | undefined;
  let closed = false;
  let leaving = false;
  let sequence = 0;
  const pending = new Map<number, (accepted: boolean) => void>();
  const listeners = new Set<() => void>();

  function current() {
    if (closed || leaving) return;
    try {
      const view = present?.();
      if (view && (!membership || membership === view.membership)) return view;
    } catch {
      // A navigated or closed host can no longer authorize presentation.
    }
  }

  function notify() {
    for (const listener of [...listeners]) listener();
  }

  function stop() {
    if (closed) return;
    closed = true;
    membership = undefined;
    snapshot = undefined;
    present = undefined;
    for (const resolve of pending.values()) resolve(false);
    pending.clear();
    port.onmessage = null;
    port.onmessageerror = null;
    port.removeEventListener("close", stop);
    port.close();
    notify();
    listeners.clear();
  }

  port.onmessage = ({ data }: MessageEvent<RoomTextHostMessage>) => {
    if (closed) return;
    if (data.type === "stop") return stop();
    // ACKs describe host commits. The FIFO stop follows all committed writes.
    if (data.type === "ack") {
      pending.get(data.id)?.(data.accepted === true);
      pending.delete(data.id);
      if (leaving && !pending.size) stop();
      return;
    }
    if (leaving || data.type !== "changed") return;
    const view = current();
    if (!view) {
      if (!pending.size) stop();
      return;
    }
    membership = view.membership;
    snapshot = view.snapshot;
    notify();
  };
  port.onmessageerror = stop;
  port.addEventListener("close", stop);
  port.postMessage({ type: "ready" });

  const access = {
    subscribe(listener: () => void) {
      if (!closed) listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    read(claim: RoomMembership) {
      return claim === membership && current() ? snapshot : undefined;
    },
    write(claim: RoomMembership, kind: RoomTextKind, text: string) {
      if (!snapshot || claim !== membership || !current() || typeof text !== "string" || !validTypedText(text) ||
          (kind !== "memo" && kind !== "chat") || sequence === Number.MAX_SAFE_INTEGER) return false;
      const id = ++sequence;
      return new Promise<boolean>(resolve => {
        pending.set(id, resolve);
        try {
          port.postMessage({ type: "write", id, kind, text });
        } catch {
          stop();
        }
      });
    },
  } satisfies Omit<RoomConversationAccess, "write"> & {
    write(claim: RoomMembership, kind: RoomTextKind, text: string): false | Promise<boolean>;
  };

  return Object.freeze({
    access: Object.freeze(access),
    membership: () => current() ? membership : undefined,
    disconnect() {
      if (closed || leaving) return;
      leaving = true;
      try {
        port.postMessage({ type: "leave" });
      } catch {
        return stop();
      }
      if (!pending.size) return stop();
      membership = undefined;
      snapshot = undefined;
      present = undefined;
      notify();
      listeners.clear();
    },
  });
}

export type RoomTextPeerConnection = ReturnType<typeof connectRoomTextPeer>;
