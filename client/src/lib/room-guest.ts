import { openLocalRoom } from "./room.ts";
import { roomGatesAllow } from "./room-gates.ts";
import type { RoomGates } from "./room-gates.ts";
import type { RoomReader } from "./room-reader.ts";

export const ROOM_GUEST_SOURCE = "https://rete-room-guest-fixture.invalid";
export const ROOM_GUEST_TTL_MS = 60_000;

export function openLocalGuestRoom(source: string, optIn: boolean, gates: RoomGates, now = Date.now) {
  if (source !== ROOM_GUEST_SOURCE || !roomGatesAllow(gates)) return;
  const host = openLocalRoom(optIn, gates);
  if (!host) return;

  // The fixture owns these handles. Structural copies carry no authority.
  const operator = Object.freeze({ account: "operator", organization: "fixture-org" });
  const guest = Object.freeze({ account: "guest", organization: operator.organization });
  const room = Object.freeze({ id: "fixture-room", organization: operator.organization });
  type Claim = Readonly<{
    account: typeof guest;
    organization: string;
    room: typeof room;
    generation: number;
  }>;
  let pending: { claim: Claim; credential: symbol; issuedAt: number; expiresAt: number } | undefined;
  let reserved: RoomReader | undefined;
  let active: RoomReader | undefined;
  let current: Claim | undefined;

  function end(cause: "revoked" | "disconnected") {
    if (reserved) host?.remove(reserved.membership, cause);
    reserved = active = current = pending = undefined;
  }

  return Object.freeze({
    operator, guest, room,
    issue(actor: unknown, account: unknown, target: unknown) {
      if (actor !== operator || account !== guest || target !== room || active || host.closeCause()) return;
      const issuedAt = now();
      const expiresAt = issuedAt + ROOM_GUEST_TTL_MS;
      if (!Number.isSafeInteger(issuedAt) || issuedAt < 0 || !Number.isSafeInteger(expiresAt)) return;
      end("revoked");
      const reader = host.invite(1, "view-only");
      if (!reader) return;
      reserved = reader;
      const claim = Object.freeze({ account: guest, organization: room.organization, room,
        generation: reader.membership.generation });
      const credential = Symbol();
      current = claim;
      pending = { claim, credential, issuedAt, expiresAt };
      return Object.freeze({ claim, credential });
    },
    join(account: unknown, claim: unknown, credential: unknown) {
      const invitation = pending;
      if (!invitation || host.closeCause() || account !== guest ||
          claim !== invitation.claim || credential !== invitation.credential) return;
      pending = undefined;
      const time = now();
      if (current !== claim || host.closeCause()) return;
      if (!Number.isSafeInteger(time) || time < invitation.issuedAt || time >= invitation.expiresAt) {
        end("revoked");
        return;
      }
      active = reserved;
      return active;
    },
    revoke(actor: unknown, claim: unknown) {
      if (actor !== operator || !current || claim !== current || host.closeCause()) return false;
      end("revoked");
      return true;
    },
    leave(account: unknown, reader: unknown) {
      if (account !== guest || !active || reader !== active || host.closeCause()) return false;
      end("disconnected");
      return true;
    },
    publish() {
      return active !== undefined && host.publish();
    },
    allows(reader: unknown, surface: unknown) {
      return !host.closeCause() && active !== undefined && reader === active && surface === "webView";
    },
    updateGates(next: RoomGates) {
      host.updateGates(next);
      if (host.closeCause()) end("revoked");
    },
    close() {
      host.close();
      end("revoked");
    },
  });
}
