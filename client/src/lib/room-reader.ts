import { createRoomQueue } from "./room-fanout.ts";
import type { RoomDelivery, RoomFrame } from "./room-fanout.ts";
import type { RoomMembership } from "./room-gates.ts";

export type RoomCloseCause = "revoked" | "disconnected" | "replaced" | "host-closed" | "gate-denied";

export type RoomReader = Readonly<{
  membership: RoomMembership;
  read: (request: RoomMembership) => RoomDelivery | undefined;
  isCurrent: (delivery: RoomDelivery) => boolean;
  snapshot: () => Readonly<{
    cause: RoomCloseCause | null;
    pending: number;
    dropped: number;
  }>;
}>;

export function createRoomReader(membership: RoomMembership) {
  const queue = createRoomQueue(membership);
  let cause: RoomCloseCause | null = null;
  let lastRead: RoomDelivery | undefined;

  const reader = Object.freeze<RoomReader>({
    membership,
    read(request: RoomMembership) {
      if (cause !== null || request !== membership || request.scope !== "view-only") return;
      const delivery = queue.pull();
      if (delivery !== undefined) lastRead = delivery;
      return delivery;
    },
    isCurrent(delivery: RoomDelivery) {
      return cause === null && lastRead !== undefined && delivery === lastRead;
    },
    snapshot: () => ({ cause, ...queue.stats() }),
  });

  return {
    reader,
    publish(frame: RoomFrame) {
      if (cause === null) queue.push(frame);
    },
    close(reason: RoomCloseCause) {
      if (cause !== null) return;
      cause = reason;
      queue.clear();
      lastRead = undefined;
    },
  };
}
