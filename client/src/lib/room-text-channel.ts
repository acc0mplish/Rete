import { bindPresentation } from "./room-text-approval.ts";
import { openSyntheticRoomConversation } from "./room-conversation.ts";
import type { RoomConversationSnapshot } from "./room-conversation.ts";
import type { RoomGates, RoomMembership, RoomViewer } from "./room-gates.ts";
import type { SyntheticRetentionApproval } from "./room-retention.ts";

export type RoomTextHostMessage =
  | { type: "changed" }
  | { type: "ack"; id: number; accepted: boolean }
  | { type: "stop" };

type Connection = { membership: RoomMembership; port: MessagePort; disconnect: () => void; last?: RoomConversationSnapshot };

export function openRoomTextHost(
  hostOptIn: boolean,
  gates: RoomGates,
  approval?: SyntheticRetentionApproval,
) {
  const conversation = openSyntheticRoomConversation(hostOptIn, gates, approval);
  if (!conversation) return;
  const connections = new Map<RoomViewer, Connection>();

  function stop(connection: Connection) {
    connections.delete(connection.membership.viewer);
    connection.port.onmessage = null;
    connection.port.onmessageerror = null;
    connection.port.removeEventListener("close", connection.disconnect);
    connection.port.postMessage({ type: "stop" } satisfies RoomTextHostMessage);
    connection.port.close();
  }

  const unsubscribe = conversation.subscribe(() => {
    for (const connection of connections.values()) {
      const { membership, port } = connection;
      const snapshot = conversation.read(membership);
      if (!snapshot) {
        stop(connection);
      } else if (connection.last && connection.last !== snapshot) {
        connection.last = snapshot;
        port.postMessage({ type: "changed" } satisfies RoomTextHostMessage);
      }
    }
    if (conversation.closeCause() !== null) unsubscribe();
  });

  return Object.freeze({
    attach(viewer: RoomViewer) {
      const membership = conversation.invite(viewer);
      if (!membership) return;
      const { port1: port, port2: peer } = new MessageChannel();
      const disconnect = () => { conversation.remove(membership, "disconnected"); };
      const connection: Connection = { membership, port, disconnect };
      connections.set(viewer, connection);
      bindPresentation(peer, () => {
        if (connections.get(viewer) !== connection || !connection.last) return;
        const snapshot = conversation.read(membership);
        if (snapshot) return { membership, snapshot };
      });
      let lastWrite = 0;
      port.addEventListener("close", disconnect);
      port.onmessageerror = disconnect;
      port.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (connections.get(viewer) !== connection || !data || typeof data !== "object") return;
        if ("type" in data && data.type === "leave" && Object.keys(data).length === 1) {
          disconnect();
        } else if ("type" in data && data.type === "ready" && Object.keys(data).length === 1) {
          // The private port authenticates the viewer. Recheck its live membership at delivery.
          if (connection.last) return;
          const snapshot = conversation.read(membership);
          if (!snapshot) return stop(connection);
          connection.last = snapshot;
          port.postMessage({ type: "changed" } satisfies RoomTextHostMessage);
        } else if (connection.last && "type" in data && data.type === "write" &&
            "id" in data && typeof data.id === "number" && Number.isSafeInteger(data.id) &&
            data.id === lastWrite + 1 && "kind" in data && "text" in data && Object.keys(data).length === 4 &&
            (data.kind === "chat" || data.kind === "memo") && typeof data.text === "string") {
          lastWrite = data.id;
          const accepted = conversation.write(membership, data.kind, data.text);
          port.postMessage({ type: "ack", id: lastWrite, accepted } satisfies RoomTextHostMessage);
        }
      };
      return peer;
    },
    revoke(viewer: RoomViewer) {
      const connection = connections.get(viewer);
      return !!connection && conversation.remove(connection.membership, "revoked");
    },
    close: conversation.close,
    updateGates: conversation.updateGates,
    readRetained: conversation.readRetained,
    advanceRetentionTo: conversation.advanceRetentionTo,
    audit: conversation.audit,
  });
}
