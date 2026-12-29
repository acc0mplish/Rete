import { displayParticipant, normalizeRoomPoint } from "./room-cursors.ts";
import type { RoomParticipant, RoomPoint } from "./room-cursors.ts";
import type { RoomMembership, RoomViewer } from "./room-gates.ts";

export type RoomAnnotation = Readonly<{
  id: number;
  author: RoomParticipant;
  from: RoomPoint;
  to: RoomPoint;
}>;
export type RoomDrawingAudit = Readonly<{
  author: RoomViewer | "host" | null;
  result: "added" | "erased" | "denied";
}>;

export function createRoomDrawing(isCurrent: (author: RoomMembership) => boolean) {
  const annotations = new Map<number, RoomAnnotation & { author: RoomMembership }>();
  const audit: RoomDrawingAudit[] = [];
  let lastId = 0;

  function record(author: RoomDrawingAudit["author"], result: RoomDrawingAudit["result"]) {
    if (audit.length === 64) audit.shift();
    audit.push(Object.freeze({ author, result }));
  }

  return {
    add(author: RoomMembership, start: RoomPoint, end: RoomPoint): number | undefined {
      const from = normalizeRoomPoint(start);
      const to = start === end ? from : normalizeRoomPoint(end);
      if (!from || !to || !isCurrent(author) || annotations.size >= 128 || lastId === Number.MAX_SAFE_INTEGER) {
        record(author.viewer, "denied");
        return;
      }
      const id = ++lastId;
      annotations.set(id, Object.freeze({ id, author, from, to }));
      record(author.viewer, "added");
      return id;
    },
    erase(actor: RoomMembership | "host", id: number): boolean {
      const annotation = annotations.get(id);
      const permitted = annotation !== undefined && (actor === "host" || actor === annotation.author);
      record(actor === "host" ? actor : actor.viewer, permitted ? "erased" : "denied");
      if (permitted) annotations.delete(id);
      return permitted;
    },
    deny: () => record(null, "denied"),
    remove(author: RoomMembership) {
      for (const [id, annotation] of annotations) {
        if (annotation.author === author) annotations.delete(id);
      }
    },
    clear: () => annotations.clear(),
    snapshot: () => [...annotations.values()].map(({ id, author, from, to }) =>
      Object.freeze({ id, author: displayParticipant(author), from, to })),
    audit: () => [...audit],
  };
}
