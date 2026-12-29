import type { RoomMembership } from "./room-gates.ts";

export type RoomParticipant = Pick<RoomMembership, "viewer" | "generation">;

export function displayParticipant({ viewer, generation }: RoomMembership): RoomParticipant {
  return Object.freeze({ viewer, generation });
}

export type RoomPoint = Readonly<{ x: number; y: number }>;
export type RoomCursor = Readonly<{ author: RoomParticipant; position: RoomPoint; sequence: number }>;

export function normalizeRoomPoint(point: RoomPoint): RoomPoint | undefined {
  const x = point?.x;
  const y = point?.y;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  return Object.freeze({ x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) });
}

export function projectRoomPoint(point: RoomPoint, width: number, height: number, zoom: number): RoomPoint {
  return { x: point.x * width * zoom, y: point.y * height * zoom };
}

// Cursor traffic updates one slot synchronously and never queues lifecycle work.
export function createRoomCursors(isCurrent: (author: RoomMembership) => boolean) {
  const latest = new Map<RoomMembership, RoomCursor>();
  return {
    update(author: RoomMembership, sequence: number, point: RoomPoint): boolean {
      if (!Number.isSafeInteger(sequence) || sequence <= (latest.get(author)?.sequence ?? 0)) return false;
      const position = normalizeRoomPoint(point);
      if (!position || !isCurrent(author) || sequence <= (latest.get(author)?.sequence ?? 0)) return false;
      latest.set(author, Object.freeze({ author: displayParticipant(author), position, sequence }));
      return true;
    },
    remove: (author: RoomMembership) => { latest.delete(author); },
    clear: () => latest.clear(),
    snapshot: () => [...latest.values()],
  };
}
