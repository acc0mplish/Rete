import { createSessionChatChannel } from "./session-chat-channel.ts";
import type { SessionChatChannelBinding } from "./session-chat-channel.ts";
import { validSessionChatText } from "./session-chat-history.ts";
import type { SessionChatEndpoint, SessionChatReceiver } from "./session-chat.ts";

// The caller hands this endpoint its dedicated port from a trusted local broker.
// Binding fields scope that capability to a session and generation.
export function createSessionChatPort(
  port: MessagePort,
  binding: SessionChatChannelBinding,
): SessionChatEndpoint {
  let channel: ReturnType<typeof createSessionChatChannel>;
  try {
    channel = createSessionChatChannel(binding);
  } catch (error) {
    port.close();
    throw error;
  }

  let receiver: SessionChatReceiver | undefined;
  let closed = false;
  let approvedLocal = false;
  let approvedPeer = false;
  let sent = 0;
  let received = 0;
  const ready = () => !closed && approvedLocal && approvedPeer && receiver?.allowed() === true;

  function finish(notifyPeer: boolean) {
    if (closed) return;
    closed = true;
    port.removeEventListener("message", onMessage);
    port.removeEventListener("messageerror", onFailure);
    port.removeEventListener("close", onClose);
    try {
      if (notifyPeer) port.postMessage(channel.encode({ kind: "close" }));
    } catch {
      // A peer that already closed cannot receive the terminal frame.
    } finally {
      port.close();
      const detached = receiver;
      receiver = undefined;
      detached?.refresh();
    }
  }

  function post(payload: Parameters<typeof channel.encode>[0]) {
    try {
      port.postMessage(channel.encode(payload));
      return true;
    } catch {
      finish(false);
      return false;
    }
  }

  function onClose() { finish(false); }
  function onFailure() { finish(true); }

  function onMessage(event: MessageEvent<unknown>) {
    if (closed) return;
    if (event.ports.length) {
      for (const transferred of event.ports) transferred.close();
      return;
    }
    const frame = channel.decode(event.data);
    if (!frame) return;
    if (frame.kind === "close") finish(false);
    if (frame.kind === "approve" && !approvedPeer) {
      approvedPeer = true;
      receiver?.refresh();
    }
    if (frame.kind === "text" && ready() && frame.sequence === received + 1 &&
        receiver?.receive(frame.text)) {
      received = frame.sequence;
    }
  }

  function refresh() {
    if (closed || !receiver) return;
    if (!receiver.allowed() && approvedLocal) {
      finish(true);
      return;
    }
    if (receiver.allowed() && !approvedLocal) {
      approvedLocal = post({ kind: "approve" });
    }
    receiver?.refresh();
  }

  return {
    attach(value) {
      if (closed || receiver) throw new Error("Chat port already used");
      if (!channel.matchesLocal(value.identity)) {
        finish(false);
        throw new Error("Chat port receiver does not match its binding");
      }
      receiver = value;
      port.addEventListener("message", onMessage);
      port.addEventListener("messageerror", onFailure);
      port.addEventListener("close", onClose);
      port.start();
      refresh();
      return () => finish(true);
    },
    ready,
    send(text) {
      if (!ready() || !validSessionChatText(text) || sent >= Number.MAX_SAFE_INTEGER) return false;
      if (!post({ kind: "text", sequence: sent + 1, text })) return false;
      sent++;
      return true;
    },
    refresh,
  };
}
