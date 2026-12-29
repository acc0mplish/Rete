import { createElement, StrictMode, useLayoutEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ROOM_GATE_KEYS } from "../../src/lib/room-gates.ts";
import { loadRoomDisplay } from "../../src/modules/room-display-entry.ts";

const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};
for (const gate of ROOM_GATE_KEYS) {
  if (await loadRoomDisplay({ ...gates, [gate]: false }) !== null) {
    throw new Error(`Display loaded with denied gate: ${gate}`);
  }
}
const display = await loadRoomDisplay(gates);
if (!display) throw new Error("Display fixture excluded");
const { RoomDisplay, openRoomDisplay, isDisplayMembership } = display;
const root = document.getElementById("root");
const viewer = Number(location.hash.slice(1));

if (viewer) {
  const host = window.opener;
  const mounted = createRoot(root);
  window.displayMounts = 0;
  function Parent({ membership, port }) {
    useLayoutEffect(() => { window.displayMounts++; }, []);
    return createElement(RoomDisplay, { membership: { ...membership }, port });
  }
  function bind(membership, port) {
    window.rerenderDisplay = () => flushSync(() => mounted.render(
      createElement(StrictMode, null, createElement(Parent, { membership, port })),
    ));
    window.rerenderDisplay();
  }
  window.unmountDisplay = () => {
    const canvas = root.querySelector("canvas");
    mounted.unmount();
    return canvas.getContext("2d").getImageData(0, 0, 192, 128).data.every(value => value === 0);
  };
  let generation = 100;
  window.rebindDisplay = () => {
    const { port1, port2 } = new MessageChannel();
    const membership = { viewer, generation: ++generation, scope: "view-only" };
    const reads = [];
    port1.onmessage = ({ data }) => {
      if (data.kind === "read") reads.push(data.after);
      else { window.displayDisconnected = membership.generation; port1.close(); }
    };
    window.displayReads = reads;
    window.sendDisplay = message => port1.postMessage({ ...message, membership });
    port2.addEventListener("message", event => { window.receivedDisplay = event.data.kind; });
    window.receivedDisplay = null;
    bind(membership, port2);
    const canvas = root.querySelector("canvas");
    return !canvas.hidden && canvas.getAttribute("aria-label") === "No frame" &&
      root.querySelector('[role="status"]').textContent === "No frame" &&
      root.querySelector("button")?.textContent === "Pause reading" &&
      canvas.getContext("2d").getImageData(0, 0, 192, 128).data.every(value => value === 0);
  };
  function accept(event) {
    const membership = event.data?.membership;
    if (event.origin !== location.origin || event.source !== host ||
        event.data?.kind !== "room-display-offer" || event.ports.length !== 1 ||
        !isDisplayMembership(membership) || membership.viewer !== viewer) return;
    window.removeEventListener("message", accept);
    bind(membership, event.ports[0]);
  }
  window.addEventListener("message", accept);
  host.postMessage({ kind: "room-display-ready" }, location.origin);
} else {
  const pending = new Map();
  const memberships = new Map();
  let owner;

  function button(label, action) {
    const element = document.createElement("button");
    element.textContent = label;
    element.addEventListener("click", action);
    root.append(element);
    return element;
  }

  window.addEventListener("message", event => {
    if (event.origin !== location.origin || event.data?.kind !== "room-display-ready") return;
    const slot = pending.get(event.source);
    if (!slot || !owner) return;
    pending.delete(event.source);
    const channel = new MessageChannel();
    const membership = owner.attach(slot, channel.port1);
    if (!membership) {
      channel.port1.close();
      channel.port2.close();
      throw new Error("Room display invitation denied");
    }
    memberships.set(slot, membership);
    event.source.postMessage({ kind: "room-display-offer", membership }, location.origin, [channel.port2]);
  });

  const start = button("Opt in", () => {
    owner = openRoomDisplay(true, gates);
    start.remove();
    for (const slot of [1, 2, 3]) {
      button(`Open viewer ${slot}`, () => {
        const child = window.open("/#" + slot, "_blank");
        if (!child) throw new Error("Viewer window blocked");
        pending.set(child, slot);
      });
    }
    button("Generate frame", () => owner.publish());
    button("Revoke viewer 3", () => owner.revoke(memberships.get(3)));
    button("Close room", () => owner.close());
    button("Deny viewing", () => owner.updateGates({ ...gates, entitled: false }));
  });
  window.addEventListener("pagehide", () => owner?.close());
  window.roomDisplaySnapshot = slot => owner?.snapshot(slot);
}
