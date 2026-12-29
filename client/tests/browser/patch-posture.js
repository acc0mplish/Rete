import "../../src/components/management/klic.css";
import { createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { createPatchPosture } from "../../../integration/management/registry/patch-posture.mjs";
import { PatchPosture } from "../../src/components/management/PatchPosture.tsx";

const initial = {
  organizationId: "fixture-org", scopeRevision: "fixture-scope", approvalRevision: "fixture-approval",
  deviceId: "fixture-device", productId: "fixture-product",
};
const siteId = "fixture-site";
const version = "123456789.123456789.123456789.123456789";
let delayed = null;
const admins = ["fixture-admin", "fixture-next-admin"];
let activeAdmin = admins[0];
let lastRead = null;

function read(selection, signal, expectedSessionKey, source = "original") {
  if (expectedSessionKey !== activeAdmin) throw new Error("Stale session");
  lastRead = { admin: activeAdmin, source, selection };
  const compare = createPatchPosture({
    scope: principal => ({
      admin: admins.includes(principal), organizationId: selection.organizationId,
      revision: selection.scopeRevision, allowed: new Set([siteId]),
    }),
    lookupScoped: ({ organizationId, deviceId, productId }) => ({
      organizationId, deviceId, siteId, allowed: true, approvalRevision: selection.approvalRevision,
      generation: 2, allowedProducts: new Set([productId]),
      snapshot: organizationId === initial.organizationId ? {
        deviceId, generation: 2, observedAt: 500, os: "linux", arch: "x64", memoryBand: "8-to-16-gib",
        software: [{ productId, version }],
      } : null,
      baseline: {
        productId, approvalRevision: selection.approvalRevision, approved: true,
        versions: [selection.approvalRevision === initial.approvalRevision ? "1.3.0" : version],
      },
      evidence: {
        deviceId, productId, approvalRevision: selection.approvalRevision, generation: 2, version, observedAt: 500,
        failure: "verification-failed", recheckRequired: true, rebootDeferred: true, activity: "idle",
      },
    }),
    now: () => 501,
    maxAgeMs: 100,
  });
  const result = compare(activeAdmin, selection);
  if (delayed?.waiting) {
    const waiting = delayed;
    return new Promise(resolve => {
      waiting.waiting = false;
      waiting.release = () => resolve(result);
      waiting.signal = signal;
    });
  }
  return Promise.resolve(result);
}

window.patchFixture = {
  get lastRead() { return lastRead; },
  defer() { delayed = { waiting: true }; },
  get pending() { return typeof delayed?.release === "function"; },
  get aborted() { return delayed?.signal?.aborted === true; },
  finish() { delayed.release(); delayed = null; },
};

const replacementRead = (selection, signal, key) => read(selection, signal, key, "replacement");

function Fixture() {
  const [sessionKey, setSessionKey] = useState(activeAdmin);
  const [replacement, setReplacement] = useState(false);
  const [selection, setSelection] = useState(initial);
  const [language, setLanguage] = useState("ko");
  return createElement("main", null,
    createElement("button", { type: "button", onClick: () => setLanguage("en") }, "English"),
    createElement("button", {
      type: "button", onClick: () => setSelection(current => ({
        ...current, approvalRevision: "fixture-approved-next",
      })),
    }, "Change approval"),
    createElement("button", {
      type: "button", onClick: () => setSelection(current => ({
        ...current, organizationId: "fixture-next-org", scopeRevision: "fixture-next-scope",
      })),
    }, "Switch organization"),
    createElement("button", {
      type: "button", onClick: () => {
        activeAdmin = activeAdmin === admins[0] ? admins[1] : admins[0];
        setSessionKey(activeAdmin);
      },
    }, "Switch administrator"),
    createElement("button", {
      type: "button", onClick: () => setReplacement(current => !current),
    }, "Switch reader"),
    createElement(PatchPosture, { selection, language, sessionKey, read: replacement ? replacementRead : read }),
  );
}

createRoot(document.getElementById("root")).render(createElement(Fixture));
