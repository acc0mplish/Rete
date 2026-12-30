import "../../src/components/management/klic.css";
import { createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { RoomControlTimeline } from "../../src/components/RoomControlTimeline.tsx";

const language = navigator.language.startsWith("ko") ? "ko" : "en";
const snapshots = __ROOM_TIMELINE_SNAPSHOTS__;
const buttonLabel = language === "ko" ? "다음 기록" : "Next snapshot";

function Fixture() {
  const [step, setStep] = useState(0);
  return createElement("main", null,
    createElement("button", {
      type: "button", disabled: step === snapshots.length - 1,
      onClick: () => setStep(step + 1),
    }, buttonLabel),
    createElement(RoomControlTimeline, { language, events: snapshots[step].member }),
    createElement(RoomControlTimeline, { language, audience: "host", events: snapshots[step].host }),
  );
}

document.documentElement.lang = language;
createRoot(document.getElementById("root")).render(createElement(Fixture));
