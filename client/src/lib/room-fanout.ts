import type { RoomMembership } from "./room-gates.ts";

export const ROOM_QUEUE_LIMIT = 2;

export type RoomFrame = Readonly<{
  sequence: number;
  column: number;
  row: number;
}>;

export type RoomDelivery = Readonly<{
  membership: RoomMembership;
  frame: RoomFrame;
}>;

export function syntheticRoomFrame(sequence: number): RoomFrame {
  const tile = (sequence - 1) % 24;
  return Object.freeze({ sequence, column: tile % 6, row: Math.floor(tile / 6) });
}

export function createRoomQueue(membership: RoomMembership) {
  const queued: RoomDelivery[] = [];
  let dropped = 0;

  return {
    push(frame: RoomFrame) {
      if (queued.length === ROOM_QUEUE_LIMIT) {
        queued.shift();
        dropped++;
      }
      queued.push(Object.freeze({ membership, frame }));
    },
    pull: () => queued.shift(),
    clear() {
      queued.length = 0;
    },
    stats: () => ({ pending: queued.length, dropped }),
  };
}
