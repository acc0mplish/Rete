import { createMemorySessionChatPair, createSessionChat } from "./session-chat.ts";
import { createSessionChatPort } from "./session-chat-port.ts";
import type { SessionChatChannelBinding } from "./session-chat-channel.ts";
import type { SessionChatAccess } from "./session-chat-policy.ts";

interface SessionChatPairOptions {
  readonly sessionId: string;
  readonly hostPeerId: string;
  readonly controllerPeerId: string;
  readonly hostAccess: SessionChatAccess;
  readonly controllerAccess: SessionChatAccess;
}

export function createLocalSessionChatRuntime(options: SessionChatPairOptions, now?: () => number) {
  const { sessionId, hostPeerId, controllerPeerId, hostAccess, controllerAccess } = options;
  const [hostEndpoint, controllerEndpoint] = createMemorySessionChatPair();
  const host = createSessionChat({
    sessionId, localPeerId: hostPeerId, remotePeerId: controllerPeerId, role: "host",
  }, hostAccess, hostEndpoint, now);
  const controller = createSessionChat({
    sessionId, localPeerId: controllerPeerId, remotePeerId: hostPeerId, role: "controller",
  }, controllerAccess, controllerEndpoint, now);
  return {
    host,
    controller,
    close() {
      host.close();
      controller.close();
    },
  };
}

export interface LocalSessionChatPortOptions extends SessionChatChannelBinding {
  readonly port: MessagePort;
  readonly access: SessionChatAccess;
  readonly approved: boolean;
}

// A successful send means queued on the local port. A fresh port and generation
// are required after either peer withdraws an advertised approval.
export function createLocalSessionChatPortRuntime(options: LocalSessionChatPortOptions, now?: () => number) {
  let access = { ...options.access };
  let approved = options.approved;
  const effectiveAccess = () => ({ ...access, enabled: access.enabled === true && approved === true });
  const chat = createSessionChat(
    options.identity, effectiveAccess(), createSessionChatPort(options.port, options), now,
  );
  return {
    ...chat,
    setAccess(next: SessionChatAccess) {
      access = { ...next };
      chat.setAccess(effectiveAccess());
    },
    setApproved(next: boolean) {
      approved = next;
      chat.setAccess(effectiveAccess());
    },
  };
}
