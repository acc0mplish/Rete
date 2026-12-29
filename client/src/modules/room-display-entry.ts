import { roomGatesAllow } from "../lib/room-gates.ts";
import type { RoomGates } from "../lib/room-gates.ts";

export async function loadRoomDisplay(gates: RoomGates) {
  if (import.meta.env.VITE_RETE_ROOM_DISPLAY_SYNTHETIC === "1" && roomGatesAllow(gates)) {
    const [{ RoomDisplay }, { openRoomDisplay }, { isDisplayMembership }] = await Promise.all([
      import("../components/RoomDisplay.tsx"),
      import("../lib/room-display-owner.ts"),
      import("../lib/room-display-channel.ts"),
    ]);
    return { RoomDisplay, openRoomDisplay, isDisplayMembership };
  }
  return null;
}
