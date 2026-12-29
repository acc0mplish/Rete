import { syntheticRoomFrame } from "./room-fanout.ts";
import { isRoomViewer, roomGatesAllow } from "./room-gates.ts";
import type { RoomGates, RoomMembership, RoomViewer } from "./room-gates.ts";
import { createRoomReader } from "./room-reader.ts";
import type { RoomCloseCause, RoomReader } from "./room-reader.ts";

type RoomEnd = Extract<RoomCloseCause, "host-closed" | "gate-denied">;
type MemberEnd = Extract<RoomCloseCause, "revoked" | "disconnected">;

export type RoomHost = Readonly<{
  invite: (viewer: RoomViewer, scope: unknown) => RoomReader | undefined;
  remove: (membership: RoomMembership, cause: MemberEnd) => boolean;
  publish: () => boolean;
  updateGates: (gates: RoomGates) => void;
  close: () => void;
  closeCause: () => RoomEnd | null;
}>;

export function openLocalRoom(hostOptIn: boolean, gates: RoomGates): RoomHost | undefined {
  if (hostOptIn !== true || !roomGatesAllow(gates)) return;

  const members = new Map<RoomViewer, ReturnType<typeof createRoomReader>>();
  let generation = 0;
  let sequence = 0;
  let cause: RoomEnd | null = null;

  function close(reason: RoomEnd) {
    if (cause !== null) return;
    cause = reason;
    for (const member of members.values()) member.close(reason);
    members.clear();
  }

  return Object.freeze<RoomHost>({
    invite(viewer, scope) {
      if (cause !== null || !isRoomViewer(viewer) || scope !== "view-only" ||
          generation === Number.MAX_SAFE_INTEGER) return;
      members.get(viewer)?.close("replaced");
      const membership = Object.freeze<RoomMembership>({ viewer, generation: ++generation, scope });
      const member = createRoomReader(membership);
      members.set(viewer, member);
      return member.reader;
    },
    remove(membership, reason) {
      if (cause !== null || (reason !== "revoked" && reason !== "disconnected")) return false;
      const member = members.get(membership?.viewer);
      if (!member || member.reader.membership !== membership) return false;
      member.close(reason);
      members.delete(membership.viewer);
      return true;
    },
    publish() {
      if (cause !== null || members.size === 0 || sequence === Number.MAX_SAFE_INTEGER) return false;
      const frame = syntheticRoomFrame(++sequence);
      for (const member of members.values()) member.publish(frame);
      return true;
    },
    updateGates(nextGates) {
      if (!roomGatesAllow(nextGates)) close("gate-denied");
    },
    close: () => close("host-closed"),
    closeCause: () => cause,
  });
}
