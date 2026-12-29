import { openLocalRoom } from "./room.ts";
import { readDisplayRequest } from "./room-display-channel.ts";
import type { RoomDisplayMessage } from "./room-display-channel.ts";
import type { RoomGates, RoomMembership, RoomViewer } from "./room-gates.ts";
import type { RoomReader } from "./room-reader.ts";

type Connection = {
  port: MessagePort;
  reader: RoomReader;
  lastSent: number;
  waiting: boolean;
  disconnect: () => void;
};

export function openRoomDisplay(optIn: boolean, gates: RoomGates) {
  const localRoom = openLocalRoom(optIn, gates);
  if (!localRoom) return;
  const room = localRoom;
  const connections = new Map<RoomViewer, Connection>();

  function send(connection: Connection, message: RoomDisplayMessage) {
    connection.port.postMessage(message);
  }

  function flush(connection: Connection) {
    const { port, reader } = connection;
    const { membership } = reader;
    const { cause } = reader.snapshot();
    if (cause) {
      connections.delete(membership.viewer);
      port.onmessage = null;
      port.removeEventListener("close", connection.disconnect);
      port.onmessageerror = null;
      send(connection, { kind: "end", membership, reason: cause });
      port.close();
      return;
    }
    if (!connection.waiting) return;
    const delivery = reader.read(membership);
    if (!delivery || !reader.isCurrent(delivery)) return;
    connection.waiting = false;
    connection.lastSent = delivery.frame.sequence;
    send(connection, { kind: "frame", membership, frame: delivery.frame });
  }

  function remove(membership: RoomMembership, reason: "revoked" | "disconnected") {
    const connection = connections.get(membership.viewer);
    if (!connection || !room.remove(membership, reason)) return false;
    flush(connection);
    return true;
  }

  return {
    attach(viewer: RoomViewer, port: MessagePort) {
      if ([...connections.values()].some(connection => connection.port === port)) return;
      const reader = room.invite(viewer, "view-only");
      if (!reader) return;
      const previous = connections.get(viewer);
      if (previous) flush(previous);

      const { membership } = reader;
      const disconnect = () => { remove(membership, "disconnected"); };
      const connection = { port, reader, lastSent: 0, waiting: false, disconnect };
      connections.set(viewer, connection);
      port.onmessage = event => {
        const request = readDisplayRequest(event.data, membership, connection.lastSent);
        if (request?.kind === "disconnect") remove(membership, "disconnected");
        if (request?.kind === "read") {
          connection.waiting = true;
          flush(connection);
        }
      };
      port.addEventListener("close", disconnect);
      port.onmessageerror = disconnect;
      return membership;
    },
    revoke: (membership: RoomMembership) => remove(membership, "revoked"),
    snapshot: (viewer: RoomViewer) => connections.get(viewer)?.reader.snapshot(),
    publish() {
      if (!room.publish()) return false;
      connections.forEach(flush);
      return true;
    },
    updateGates(next: RoomGates) {
      room.updateGates(next);
      connections.forEach(flush);
    },
    close() {
      room.close();
      connections.forEach(flush);
    },
  };
}
