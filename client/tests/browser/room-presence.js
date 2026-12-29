import "../../src/components/management/klic.css";
import { createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { RoomPresence } from "../../src/components/RoomPresence.tsx";
import { openLocalRoomPresence } from "../../src/lib/room-presence.ts";

const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};
const language = navigator.language.startsWith("ko") ? "ko" : "en";
const labels = language === "ko" ? {
  populate: "합성 데이터 표시", zoom: "확대 및 크기 변경", replace: "시청자 교체",
  revoke: "시청 권한 회수", leave: "방 나가기", deny: "방 접근 차단",
  host: "방장으로 보기", rejected: "오래되거나 위조된 등록 거부",
} : {
  populate: "Show synthetic data", zoom: "Zoom and resize", replace: "Replace viewer",
  revoke: "Revoke viewing", leave: "Leave room", deny: "Deny room access",
  host: "View as host", rejected: "Stale or forged membership rejected",
};
const room = openLocalRoomPresence(true, gates);
const first = room.invite(1, "view-only").membership;
const second = room.invite(2, "view-only").membership;

const from = { x: 0.25, y: 0.25 };
const to = { x: 0.5, y: 0.5 };

function Fixture() {
  const [active, setActive] = useState(first);
  const [zoomed, setZoomed] = useState(false);
  const [host, setHost] = useState(false);
  const [rejected, setRejected] = useState(false);

  function action(key, run) {
    return createElement("button", { type: "button", onClick() {
      run();
    } }, labels[key]);
  }

  return createElement("main", null,
    action("populate", () => {
      room.updateCursor(active, 1, from);
      room.updateCursor(second, 1, to);
      room.annotate(active, from, to);
      room.annotate(second, to, from);
    }),
    action("zoom", () => setZoomed(true)),
    action("host", () => setHost(true)),
    action("replace", () => {
      setHost(false);
      const old = active;
      const activeNext = room.invite(1, "view-only").membership;
      setActive(activeNext);
      setRejected(!room.updateCursor(old, 2, to) &&
        !room.updateCursor({ ...activeNext }, 1, from) &&
        room.annotate(old, from, to) === undefined);
      room.updateCursor(activeNext, 1, from);
      room.annotate(activeNext, from, to);
    }),
    action("revoke", () => room.remove(active, "revoked")),
    action("leave", () => room.remove(second, "disconnected")),
    action("deny", () => room.updateGates({ ...gates, entitled: false })),
    rejected && createElement("p", { role: "status" }, labels.rejected),
    createElement(RoomPresence, {
      language, subscribe: room.subscribe, revision: room.revision, snapshot: room.snapshot,
      hostSnapshot: host ? room.hostSnapshot : undefined, width: zoomed ? 160 : 320, height: zoomed ? 80 : 200,
      zoom: zoomed ? 2 : 1, perspective: host ? "host" : active,
      onErase(id) {
        if (host) room.eraseAsHost(id);
        else room.erase(active, id);
      },
    }),
  );
}

document.documentElement.lang = language;
createRoot(document.getElementById("root")).render(createElement(Fixture));
