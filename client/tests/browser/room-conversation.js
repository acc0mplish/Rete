import "../../src/components/management/klic.css";
import { createElement, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { RoomConversation } from "../../src/components/RoomConversation.tsx";
import { openSyntheticRoomConversation } from "../../src/lib/room-conversation.ts";

const language = navigator.language.startsWith("ko") ? "ko" : "en";
document.documentElement.lang = language;
const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};
const copy = language === "ko"
  ? { remove: "동료 내보내기", replace: "참여자 교체", close: "방 닫기", deny: "조직 허용 취소", start: "새 방 열기" }
  : { remove: "Remove peer", replace: "Replace participant", close: "Close room", deny: "Deny organization gate", start: "Open new room" };

function newRoom() {
  const conversation = openSyntheticRoomConversation(true, gates);
  return { conversation, membership: conversation.invite(1), peer: conversation.invite(2) };
}

function Fixture() {
  const [room, setRoom] = useState(newRoom);
  const { conversation, membership, peer } = room;
  return createElement("main", null,
    createElement(Controls, { room, setRoom }),
    createElement(RoomConversation, { conversation, membership, language }),
    createElement(RoomConversation, { conversation, membership: peer, language }),
  );
}

function Controls({ room, setRoom }) {
  const { conversation, peer } = room;
  const cause = useSyncExternalStore(conversation.subscribe, conversation.closeCause);
  const present = useSyncExternalStore(conversation.subscribe, () => !!conversation.read(peer));
  const button = (label, onClick) => createElement("button", { type: "button", onClick }, label);
  if (cause) return button(copy.start, () => setRoom(newRoom()));
  return createElement("div", null,
    button(copy.replace, () => setRoom({ ...room, membership: conversation.invite(1) })),
    present && button(copy.remove, () => conversation.remove(peer, "revoked")),
    button(copy.close, conversation.close),
    button(copy.deny, () => conversation.updateGates({ ...gates, organizationAllows: false })),
  );
}

createRoot(document.getElementById("root")).render(createElement(Fixture));
