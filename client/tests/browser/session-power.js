import { createElement, Fragment, useRef } from "react";
import { createRoot } from "react-dom/client";
import LocalPower from "../../src/components/LocalPower";
import SessionPower from "../../src/components/SessionPower";
import { createSessionPower } from "../../src/lib/session-power";

const battery = Object.assign(new EventTarget(), { level: 0.67, charging: false });
Object.defineProperty(navigator, "getBattery", { value: async () => battery });

let grant;
let releases = 0;
const power = createSessionPower({
  acquire() {
    grant = Promise.withResolvers();
    return grant.promise;
  },
});
power.update({
  scope: { ownerId: "fixture-owner", sessionId: "fixture-session", connectionEpoch: 1, deviceId: "fixture-host" },
  access: "allowed",
  hostPower: { percent: 42, state: "charging" },
});

window.sessionPowerFixture = {
  end: () => power.end(),
  grant() {
    grant.resolve({
      async release() {
        if (++releases === 1) throw new Error("Synthetic release failure");
      },
    });
  },
  releases: () => releases,
};

function Fixture() {
  const toolbar = useRef(null);
  return createElement(Fragment, null,
    createElement("header", { ref: toolbar }, createElement(LocalPower, { toolbar })),
    createElement(SessionPower, { controller: power }),
  );
}

createRoot(document.getElementById("root")).render(createElement(Fixture));
