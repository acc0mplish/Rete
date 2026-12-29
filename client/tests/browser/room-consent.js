import "../../src/components/management/klic.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { RoomConsent } from "../../src/components/RoomConsent.tsx";
import { openLocalRoomConsent } from "../../src/lib/room-consent.ts";

const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};
const language = navigator.language.startsWith("ko") ? "ko" : "en";
const labels = language === "ko"
  ? ["방 구성 변경", "시청자 등록", "시청자 퇴장", "시청자 다시 등록", "시청 자격 중지",
    "시청 자격 복원", "호스트 모의 제어", "시청자 모의 제어", "방 허용 차단", "방 닫기"]
  : ["Room controls", "Register viewer", "Remove viewer", "Register viewer again", "Suspend viewer eligibility",
    "Restore viewer eligibility", "Simulate host control", "Simulate viewer control", "Deny room gate", "Close room"];
const room = openLocalRoomConsent(true, gates);
let member;
const register = () => { member = room.invite(1)?.membership; };
const actions = [
  register, () => member && room.leave(member), register,
  () => member && room.setEligible(member, false), () => member && room.setEligible(member, true),
  () => room.simulateControl("host"), () => member && room.simulateControl(member),
  () => room.updateGates({ ...gates, organizationAllows: false }), () => room.close(),
];
document.documentElement.lang = language;
createRoot(document.getElementById("root")).render(createElement("main", null,
  createElement(RoomConsent, { room, language }),
  createElement("section", { "aria-label": labels[0] }, actions.map((action, index) =>
    createElement("button", { type: "button", key: labels[index + 1], onClick: action }, labels[index + 1]))),
));
