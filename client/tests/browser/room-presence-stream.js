import "../../src/components/management/klic.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { loadRoomPresenceEntry } from "../../src/modules/room-presence-entry.ts";

const { RoomPresence, openLocalRoomPresenceStream, openRoomPresenceViewer } = await loadRoomPresenceEntry();
const room = openLocalRoomPresenceStream(true, {
  includedInBuild: true, enabled: true, organizationAllows: true, entitled: true, supportsViewOnly: true,
});
const language = navigator.language.startsWith("ko") ? "ko" : "en";
const point = { x: 0.25, y: 0.5 };
const counts = { sent: 0, delivered: 0, withheld: 0, acknowledged: 0 };
const evidence = document.createElement("output");
evidence.id = "cursor-counts";
document.body.append(evidence);
let stalled = false;

function count(key) {
  counts[key]++;
  evidence.textContent = JSON.stringify(counts);
}

function attach(number) {
  const reader = room.invite(number, "view-only");
  const cursor = new MessageChannel();
  const control = new MessageChannel();
  if (number === 1) {
    const hostPost = cursor.port1.postMessage.bind(cursor.port1);
    cursor.port1.postMessage = message => {
      if (stalled && message.kind === "cursor") count("sent");
      hostPost(message);
    };
    const viewerPost = cursor.port2.postMessage.bind(cursor.port2);
    cursor.port2.postMessage = message => {
      if (message.kind === "ack") {
        if (stalled) {
          count("withheld");
          return;
        }
      }
      viewerPost(message);
    };
    cursor.port1.addEventListener("message", ({ data }) => {
      if (data.kind === "ack") count("acknowledged");
    });
    cursor.port2.addEventListener("message", ({ data }) => {
      if (stalled && data.kind === "cursor") count("delivered");
    });
  }
  if (number === 2) {
    const post = cursor.port2.postMessage.bind(cursor.port2);
    cursor.port2.postMessage = message => {
      if (!window.dropSecondAck || message.kind !== "ack") post(message);
    };
  }
  const viewer = openRoomPresenceViewer({ cursor: cursor.port2, control: control.port2 }, reader);
  if (!room.attach(reader, { cursor: cursor.port1, control: control.port1 })) throw new Error("Attach failed");
  return { reader, viewer };
}

const a = attach(1);
const b = attach(2);
room.updateCursor(a.reader.membership, 1, point);
room.annotate(a.reader.membership, point, point);

function panel(id, { reader, viewer }) {
  return createElement("div", { id }, createElement(RoomPresence, {
    ...viewer, language, perspective: reader.membership, width: 280, height: 120, zoom: 1,
    onErase: viewer.erase,
  }));
}

document.documentElement.lang = language;
createRoot(document.getElementById("root")).render(createElement("main", null,
  createElement("button", { onClick() {
    stalled = true;
    for (let seq = 2; seq <= 10_001; seq++) room.updateCursor(a.reader.membership, seq, point);
  } }, "Stall cursor delivery"),
  createElement("button", { onClick() { room.remove(a.reader.membership, "revoked"); } }, "Revoke viewer"),
  createElement("button", { onClick() {
    window.dropSecondAck = true;
    room.updateCursor(b.reader.membership, 1, point);
  } }, "Drop second ACK"),
  panel("stalled-viewer", a),
  panel("remaining-viewer", b),
));
