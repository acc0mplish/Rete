import "../../src/components/management/klic.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { CodecObservation } from "../../src/components/management/CodecObservation.tsx";

const scopeRevision = 4;
const devices = new Map([
  ["test-codec-a", {
    scopeRevision, deviceId: "test-codec-a", generation: 2,
    evidence: { codec: "av1", supported: true, failureCategory: null },
  }],
  ["test-codec-b", {
    scopeRevision, deviceId: "test-codec-b", generation: 3,
    evidence: { codec: "h265", supported: false, failureCategory: "decoderMissing" },
  }],
  ["test-codec-unreported", {
    scopeRevision, deviceId: "test-codec-unreported", generation: 1, evidence: null,
  }],
  ["test-codec-extra", {
    scopeRevision, deviceId: "test-codec-extra", generation: 1,
    evidence: { codec: "av1", supported: true, failureCategory: null },
    hardwareModel: "test-model",
  }],
]);
const reads = [];
const reader = {
  async detail(deviceId, signal) {
    reads.push(deviceId);
    if (signal.aborted) throw new DOMException("aborted", "AbortError");
    if (deviceId === "test-codec-denied") throw { status: 403 };
    const response = devices.get(deviceId);
    if (response === undefined) throw { status: 404 };
    return structuredClone(response);
  },
};
const root = createRoot(document.getElementById("root"));
let locale = navigator.language.startsWith("ko") ? "ko" : "en";

function render() {
  document.documentElement.lang = locale;
  flushSync(() => root.render(createElement(CodecObservation, {
    locale, scopeKey: "test-organization:test-admin", scopeRevision, reader,
  })));
}

window.codecObservationFixture = {
  reads,
  setLocale(next) {
    if (next === "ko" || next === "en") {
      locale = next;
      render();
    }
  },
};
render();
