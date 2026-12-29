import "../../src/components/management/klic.css";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { MobileRole } from "../../src/components/management/MobileRole.tsx";

const DEVICE_ID = "fixture-device";
const OTHER_DEVICE_ID = "fixture-other-device";
const LAST_SEEN_AT = Date.UTC(2026, 11, 30, 12, 34, 56);
const binding = { organizationId: "org", siteId: "site" };
const SCOPE = Object.freeze({ ...binding, deviceId: DEVICE_ID, generation: 2, observationEpoch: 1, allowed: true });

function dto(overrides = {}) {
  return Object.freeze({
    ...binding, deviceId: DEVICE_ID,
    generation: 2, observationEpoch: 1, sequence: 1,
    platform: "android",
    role: "controller",
    display: "not-applicable",
    input: "enabled",
    lastSeenAt: LAST_SEEN_AT,
    delayed: false,
    ...overrides,
  });
}

const scenarios = Object.freeze({
  accepted: { dto: dto(), scope: SCOPE },
  "late-epoch": {
    dto: dto({ sequence: 99, role: "share", display: "active" }),
    scope: { ...SCOPE, observationEpoch: 2 },
  },
  ...Object.fromEntries([7, 8, 9, 10].map(sequence =>
    ["fresh-" + sequence, { dto: dto({ sequence, observationEpoch: 2 }), scope: { ...SCOPE, observationEpoch: 2 } }])),
  restored: { dto: dto({ sequence: 6, role: "share", display: "active" }), scope: SCOPE },
  alternate: {
    dto: dto({ deviceId: OTHER_DEVICE_ID }),
    scope: { ...SCOPE, deviceId: OTHER_DEVICE_ID },
  },
  stale: {
    dto: dto({
      sequence: 2, role: "share", display: "stale", input: "enabled",
      lastSeenAt: LAST_SEEN_AT, delayed: true,
    }),
    scope: SCOPE,
  },
  "ios-share": {
    dto: dto({ sequence: 3, platform: "ios", role: "share", display: "active", input: "enabled" }),
    scope: SCOPE,
  },
  enabled: { dto: dto({ sequence: 4, role: "share", display: "active" }), scope: SCOPE },
  stopped: { dto: dto({ sequence: 5, role: "share", display: "stopped", input: "disabled" }), scope: SCOPE },
  denied: { dto: null, scope: Object.freeze({ ...SCOPE, allowed: false }) },
  "access-failure": { dto: null, scope: SCOPE },
  "replaced-old": {
    dto: dto({ generation: 1 }),
    scope: Object.freeze({ ...SCOPE, generation: 3 }),
  },
  "replaced-new": {
    dto: dto({ generation: 3, role: "share", display: "active", input: "disabled" }),
    scope: Object.freeze({ ...SCOPE, generation: 3 }),
  },
  "other-org": { dto: dto(), scope: { ...SCOPE, organizationId: "next" } },
  "other-site": { dto: dto({ delayed: true }), scope: { ...SCOPE, siteId: "next" } },
  "other-device": {
    dto: dto({ deviceId: OTHER_DEVICE_ID }),
    scope: SCOPE,
  },
});

const initialLanguage = navigator.language.toLowerCase().startsWith("ko") ? "ko" : "en";
let currentLanguage = initialLanguage;
document.documentElement.lang = currentLanguage;

const root = createRoot(document.getElementById("root"));

function show(name, language = currentLanguage) {
  const scenario = scenarios[name];
  if (!scenario) throw new Error("Unknown mobile role scenario");
  if (language !== "ko" && language !== "en") throw new Error("Unsupported fixture language");
  currentLanguage = language;
  document.documentElement.lang = language;
  flushSync(() => root.render(createElement(MobileRole, {
    dto: scenario.dto,
    scope: scenario.scope,
    language,
  })));
}

window.mobileRoleFixture = Object.freeze({
  show,
  scenarios: Object.freeze(Object.keys(scenarios)),
  deviceId: DEVICE_ID,
  otherDeviceId: OTHER_DEVICE_ID,
  lastSeenAt: LAST_SEEN_AT,
});

show("accepted");
