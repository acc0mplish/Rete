export type SessionChatRole = "host" | "controller";

export interface SessionChatIdentity {
  readonly sessionId: string;
  readonly localPeerId: string;
  readonly remotePeerId: string;
  readonly role: SessionChatRole;
}

export interface SessionChatAccess {
  readonly includedInBuild: boolean;
  readonly enabled: boolean;
  readonly organizationAllows: boolean;
  readonly tier: "free" | "other";
  readonly localSupportsChat: boolean;
  readonly remoteSupportsChat: boolean;
}

export function allowsSessionChat(access: SessionChatAccess): boolean {
  return access.includedInBuild === true && access.enabled === true &&
    access.organizationAllows === true && access.tier === "free" &&
    access.localSupportsChat === true && access.remoteSupportsChat === true;
}

export function matchesSessionChatPeers(a: SessionChatIdentity, b: SessionChatIdentity): boolean {
  const oppositeRoles = (a.role === "host" && b.role === "controller") ||
    (a.role === "controller" && b.role === "host");
  return oppositeRoles && !!a.sessionId.trim() && a.sessionId === b.sessionId &&
    !!a.localPeerId.trim() && !!b.localPeerId.trim() && a.localPeerId !== b.localPeerId &&
    a.localPeerId === b.remotePeerId && a.remotePeerId === b.localPeerId;
}
