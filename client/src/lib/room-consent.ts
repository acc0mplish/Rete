import { openLocalRoom } from "./room.ts";
import { roomGatesAllow } from "./room-gates.ts";
import type { RoomGates, RoomMembership, RoomViewer } from "./room-gates.ts";
import type { RoomReader } from "./room-reader.ts";
import { createRoomControlHistory } from "./room-events.ts";
import type { RoomActor } from "./room-events.ts";

type ConsentClaim = Readonly<{ actor: RoomActor }>;
type Participant = {
  actor: RoomActor;
  reader?: RoomReader;
  eligible: boolean;
  consented: boolean;
  claim: ConsentClaim;
};

function participant(actor: RoomActor, reader?: RoomReader): Participant {
  return { actor, reader, eligible: true, consented: false, claim: Object.freeze({ actor }) };
}

export type LocalRoomConsent = NonNullable<ReturnType<typeof openLocalRoomConsent>>;

export function openLocalRoomConsent(hostOptIn: boolean, gates: RoomGates) {
  const openedRoom = openLocalRoom(hostOptIn, gates);
  if (!openedRoom) return;
  const room = openedRoom;

  const members = new Map<"host" | RoomViewer, Participant>([["host", participant("host")]]);
  const ineligible = new Set<RoomViewer>();
  const listeners = new Set<() => void>();
  const history = createRoomControlHistory();

  function active(actor: RoomActor) {
    if (room.closeCause() !== null || !actor) return;
    const row = members.get(actor === "host" ? actor : actor.viewer);
    if (row?.actor === actor && (!row.reader || row.reader.snapshot().cause === null)) return row;
  }

  function snapshot() {
    const cause = room.closeCause();
    const participants = [...members.values()].map(({ actor, eligible, consented, claim }) =>
      Object.freeze({ actor, eligible, consented, claim }));
    return Object.freeze({
      cause,
      canRecord: cause === null && participants.every(row => row.eligible && row.consented),
      participants: Object.freeze(participants),
      events: history.snapshot(),
    });
  }

  let state = snapshot();
  function refresh() {
    state = snapshot();
    for (const listener of listeners) listener();
  }

  function invalidateClaims() {
    for (const row of members.values()) row.claim = Object.freeze({ actor: row.actor });
  }

  function finish() {
    history.transition(null);
    members.clear();
    ineligible.clear();
    refresh();
  }

  return Object.freeze({
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    invite(viewer: RoomViewer) {
      const previous = members.get(viewer);
      const reader = room.invite(viewer, "view-only");
      if (!reader) return;
      if (previous && history.current() === previous.actor) history.transition(null);
      const next = participant(reader.membership, reader);
      next.eligible = !ineligible.has(viewer);
      members.set(viewer, next);
      invalidateClaims();
      refresh();
      return reader;
    },
    leave(membership: RoomMembership) {
      if (!room.remove(membership, "disconnected")) return false;
      if (history.current() === membership) history.transition(null);
      members.delete(membership.viewer);
      invalidateClaims();
      refresh();
      return true;
    },
    setEligible(actor: RoomActor, eligible: boolean) {
      const row = active(actor);
      if (!row || typeof eligible !== "boolean" || row.eligible === eligible) return false;
      if (actor !== "host") {
        if (eligible) ineligible.delete(actor.viewer);
        else ineligible.add(actor.viewer);
      }
      row.eligible = eligible;
      row.consented = false;
      if (!eligible && history.current() === actor) history.transition(null);
      invalidateClaims();
      refresh();
      return true;
    },
    setConsent(actor: RoomActor, claim: ConsentClaim, consented: boolean) {
      const row = active(actor);
      if (!row?.eligible || row.claim !== claim || typeof consented !== "boolean" ||
          row.consented === consented) return false;
      row.consented = consented;
      row.claim = Object.freeze({ actor });
      refresh();
      return true;
    },
    simulateControl(actor: RoomActor) {
      if (!active(actor)?.eligible || !history.transition(actor)) return false;
      refresh();
      return true;
    },
    updateGates(next: RoomGates) {
      if (room.closeCause() !== null || roomGatesAllow(next)) return;
      room.updateGates(next);
      finish();
    },
    close() {
      if (room.closeCause() !== null) return;
      room.close();
      finish();
    },
  });
}
