import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { loadGuestView } from "../../src/modules/guest-view-entry.ts";

const root = document.getElementById("root");
if (root && location.origin === "https://rete-room-guest-fixture.invalid" &&
    location.pathname === "/guest" && !location.search && !location.hash && loadGuestView) {
  const { GuestView } = await loadGuestView();
  const language = navigator.language.toLowerCase().startsWith("ko") ? "ko" : "en";
  document.documentElement.lang = language;
  createRoot(root).render(createElement(GuestView, {
    language,
    gates: {
      includedInBuild: true,
      enabled: true,
      organizationAllows: true,
      entitled: true,
      supportsViewOnly: true,
    },
  }));
}

// Hold an already-authorized reply past host invalidation, even if fetch is aborted.
if (import.meta.env.VITE_RETE_GUEST_VIEW === "1" &&
    document.querySelector('meta[name="guest-actions"][content="synthetic"]')) {
  const send = window.fetch.bind(window);
  window.holdGuestReply = (kind) => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let started;
    window.replyHeld = false;
    window.pointerFlashed = false;
    const observer = new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node.matches?.('[data-testid="guest-synthetic-pointer"]')) window.pointerFlashed = true;
      }
    });
    observer.observe(root, { subtree: true, childList: true });
    let clicked = false;
    window.fetch = async (url, options) => {
      if (url !== "/api/guest-view/action") return send(url, options);
      const action = JSON.parse(options.body).kind;
      if (action === "basic-indicator") {
        clicked = true;
        started = performance.now();
      }
      const hold = clicked && action === kind;
      const response = await send(url, { ...options, signal: undefined });
      if (hold) {
        const read = response.json.bind(response);
        response.json = async () => {
          const body = await read();
          if (body.receipt.decision === "allow") {
            window.replyHeld = true;
            await gate;
          }
          return body;
        };
      }
      return response;
    };
    window.releaseGuestReply = async () => {
      window.fetch = send;
      release();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      observer.disconnect();
      return !window.pointerFlashed && performance.now() - started < 500;
    };
  };
}
