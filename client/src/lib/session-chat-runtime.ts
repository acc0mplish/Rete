import { createMemorySessionChatPair, createSessionChat } from "./session-chat.ts";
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
