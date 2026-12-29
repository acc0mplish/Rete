import type { RoomConversationSnapshot } from "./room-conversation.ts";
import type { RoomMembership } from "./room-gates.ts";

// A trusted host supplies this capability out of band. Never queue text on a port.
// A same-origin window transfer must hand off the matching capability separately.
export type RoomTextPresentation = () => {
  membership: RoomMembership;
  snapshot: RoomConversationSnapshot;
} | undefined;

const presentations = new WeakMap<MessagePort, RoomTextPresentation>();

export function bindPresentation(port: MessagePort, read: RoomTextPresentation) {
  presentations.set(port, read);
}

export function takePresentation(port: MessagePort) {
  const read = presentations.get(port);
  presentations.delete(port);
  return read;
}
