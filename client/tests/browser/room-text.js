import "../../src/components/management/klic.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { loadRoomTextEntry } from "../../src/modules/room-text-entry.ts";

const { RoomTextPeer, openRoomTextHost, connectRoomTextPeer, takePresentation } = await loadRoomTextEntry();
const language = navigator.language.startsWith("ko") ? "ko" : "en";
document.documentElement.lang = language;
const root = createRoot(document.getElementById("root"));
const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};

if (window.opener) {
  const opener = window.opener;
  let active;
  addEventListener("message", event => {
    if (event.source === opener && event.origin === location.origin &&
        event.data === "room-text-cancelled") window.invitationCancelled = true;
    if (event.source !== opener || event.origin !== location.origin ||
        event.data !== "room-text-port" || event.ports.length !== 1 || active) return;
    const port = event.ports[0];
    const present = window.roomPresentation;
    delete window.roomPresentation;
    const connect = () => {
      active = connectRoomTextPeer(port, present);
      active.access.subscribe(() => {
        window.roomText.observed ||= !!active.membership();
        window.roomText.notified = true;
      });
      root.render(createElement(RoomTextPeer, { peer: active, language }));
    };
    window.roomText = {
      send: message => port.postMessage(message),
      observed: false,
      submitTwiceAndEdit() {
        const input = document.querySelector("textarea");
        input.form.requestSubmit();
        input.form.requestSubmit();
        input.value = "next message";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.form.requestSubmit();
        input.value = "newer draft";
        input.dispatchEvent(new Event("input", { bubbles: true }));
      },
      revokeAndSubmit(viewer) {
        const input = document.querySelector("textarea");
        opener.roomText.revoke(viewer);
        input.form.requestSubmit();
        return input.value;
      },
      fits() {
        const panel = document.querySelector(".room-text-peer");
        return innerWidth === 320 && document.documentElement.scrollWidth <= innerWidth &&
          panel.scrollWidth <= panel.clientWidth && !document.querySelector("audio, video, iframe");
      },
    };
    if (window.delayReception) {
      port.postMessage({ type: "ready" });
      window.roomText.ready = () => !!present();
      window.roomText.resume = connect;
    } else connect();
  });
  addEventListener("pagehide", () => active?.disconnect());
  opener.postMessage("room-text-ready", location.origin);
} else {
  const pending = new Map();
  let host = openRoomTextHost(true, gates);
  addEventListener("pagehide", () => host.close());
  addEventListener("message", event => {
    if (event.origin !== location.origin || event.data !== "room-text-ready") return;
    const invited = pending.get(event.source);
    if (!invited) {
      if (event.source) event.source.postMessage("room-text-cancelled", location.origin);
      return;
    }
    pending.delete(event.source);
    const port = invited.host.attach(invited.viewer);
    if (port) {
      event.source.roomPresentation = takePresentation(port);
      event.source.delayReception = invited.delay;
      event.source.postMessage("room-text-port", location.origin, [port]);
    }
  });
  function invite(viewer, delay = false) {
    const peer = window.open(location.href, "_blank");
    if (!peer) throw new Error("Peer window blocked");
    for (const [target, invite] of pending) if (invite.viewer === viewer) pending.delete(target);
    pending.set(peer, { host, viewer, delay });
    return peer;
  }
  window.roomText = {
    invite(viewer) { invite(viewer); },
    async checkLateInvitation(cancel) {
      const page = invite(2, true);
      try {
        const wait = async predicate => {
          const deadline = performance.now() + 5000;
          while (!predicate()) {
            if (performance.now() > deadline) throw new Error("Invitation timeout");
            await new Promise(resolve => setTimeout(resolve, 20));
          }
        };
        if (cancel) {
          if (!this.revoke(2)) return false;
          await wait(() => page.invitationCancelled);
          return !page.roomText;
        }
        await wait(() => page.roomText?.ready?.());
        if (!this.revoke(2)) return false;
        page.roomText.resume();
        await wait(() => page.roomText.notified && page.document.querySelector("[role=status]"));
        return !page.roomText.observed && !page.document.querySelector("form, textarea, [role=log]");
      } finally {
        page.close();
      }
    },
    revoke(viewer) {
      let cancelled = false;
      for (const [target, invite] of pending) {
        if (invite.viewer === viewer) cancelled = pending.delete(target);
      }
      return host.revoke(viewer) || cancelled;
    },
    deny(key) { pending.clear(); host.updateGates({ ...gates, [key]: false }); },
    close() { pending.clear(); host.close(); },
    retained: () => host.readRetained() ?? null,
    advance: time => host.advanceRetentionTo(time),
    audit: () => host.audit(),
    start(retain = false) {
      pending.clear();
      host.close();
      host = openRoomTextHost(true, gates, retain
        ? { syntheticOnly: true, separatelyApproved: true, ttlMs: 25 }
        : undefined);
    },
  };
}
