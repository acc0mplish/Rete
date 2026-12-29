import { validSessionChatText } from "./session-chat-history.ts";
import { matchesSessionChatPeers } from "./session-chat-policy.ts";
import type { SessionChatIdentity } from "./session-chat-policy.ts";

export interface SessionChatChannelBinding {
  readonly identity: SessionChatIdentity;
  readonly generation: number;
}

type Payload =
  | { kind: "approve" | "close" }
  | { kind: "text"; sequence: number; text: string };

function validGeneration(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}

export function createSessionChatChannel(binding: SessionChatChannelBinding) {
  const identity = { ...binding.identity };
  const { generation } = binding;
  const peer: SessionChatIdentity = {
    sessionId: identity.sessionId,
    localPeerId: identity.remotePeerId,
    remotePeerId: identity.localPeerId,
    role: identity.role === "host" ? "controller" : "host",
  };
  if (!validGeneration(generation) || !matchesSessionChatPeers(identity, peer)) {
    throw new Error("Invalid chat channel binding");
  }

  return {
    matchesLocal(local: SessionChatIdentity) {
      return matchesSessionChatPeers(local, peer);
    },
    encode(payload: Payload) {
      return { ...identity, generation, ...payload };
    },
    decode(value: unknown): Payload | undefined {
      if (typeof value !== "object" || value === null) return;
      const frame = value as Record<string, unknown>;
      if (frame.sessionId !== peer.sessionId || frame.localPeerId !== peer.localPeerId ||
          frame.remotePeerId !== peer.remotePeerId || frame.role !== peer.role ||
          frame.generation !== generation) return;
      if (frame.kind === "approve" || frame.kind === "close") return { kind: frame.kind };
      if (frame.kind === "text" && typeof frame.sequence === "number" &&
          validGeneration(frame.sequence) && validSessionChatText(frame.text)) {
        return { kind: "text", sequence: frame.sequence, text: frame.text };
      }
    },
  };
}
