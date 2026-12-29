import type { RoomMembership } from "./room-gates.ts";

export type RoomActor = "host" | RoomMembership;
type ControlActor = Readonly<{
  role: "host" | "viewer";
  viewer: number | null;
  generation: number | null;
}>;
export type RoomControlEvent = Readonly<{
  sequence: number;
  at: string;
  from: ControlActor | null;
  to: ControlActor | null;
}>;

function describe(actor: RoomActor | null): ControlActor | null {
  if (actor === null) return null;
  return Object.freeze(actor === "host"
    ? { role: "host", viewer: null, generation: null }
    : { role: "viewer", viewer: actor.viewer, generation: actor.generation });
}

export function createRoomControlHistory() {
  const events: RoomControlEvent[] = [];
  let current: RoomActor | null = null;

  return {
    transition(next: RoomActor | null): boolean {
      if (next === current) return false;
      events.push(Object.freeze({
        sequence: events.length + 1,
        at: new Date().toISOString(),
        from: describe(current),
        to: describe(next),
      }));
      current = next;
      return true;
    },
    current: () => current,
    snapshot: () => Object.freeze(events.slice()),
  };
}
