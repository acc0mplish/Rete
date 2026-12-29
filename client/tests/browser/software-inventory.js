import "../../src/styles.css";
import "../../src/components/management/klic.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { SoftwareInventory } from "../../src/components/management/SoftwareInventory.tsx";

const deviceId = "test-managed-device";
const productId = "test-editor";
const software = [{ productId, version: "12.4.1" }];
const rows = [
  { deviceId, status: "reported", snapshot: {
    deviceId, generation: 2, observedAt: 1_800_000_000_000, software,
    os: "linux", arch: "arm64", memoryBand: "8-to-16-gib",
  } },
  { deviceId: "test-unreported", status: "unreported", snapshot: null },
  { deviceId: "test-rejected", status: "rejected", snapshot: null },
];
const root = createRoot(document.getElementById("root"));
let scopeRevision = 1;
let locale = "ko";
let auditAvailable = true;
let pause = false;
let finish;
let pendingSignal;

const reader = {
  async list(query) {
    if (!auditAvailable) throw new Error("test-audit-failure");
    return {
      scopeRevision,
      items: rows
        .filter(row => scopeRevision === 1 || row.deviceId !== deviceId)
        .filter(row => !query.productId || !row.snapshot || row.snapshot.software.some(
          item => item.productId === query.productId && item.version === query.version,
        ))
        .map(({ deviceId, status }) => ({ deviceId, status })),
    };
  },
  async detail(id, signal) {
    if (!auditAvailable) throw new Error("test-audit-failure");
    const row = id === deviceId && scopeRevision !== 1 ? null : rows.find(item => item.deviceId === id) ?? null;
    const response = { scopeRevision, row };
    if (!pause) return response;
    pendingSignal = signal;
    return new Promise(resolve => { finish = () => resolve(response); });
  },
};

function render() {
  document.documentElement.lang = locale;
  flushSync(() => root.render(createElement(SoftwareInventory, {
    locale, scopeKey: "test-organization:test-admin", scopeRevision, reader,
  })));
}

window.softwareInventoryFixture = {
  english() { locale = "en"; render(); },
  pauseDetail() { pause = true; },
  narrow() { scopeRevision++; render(); },
  finishDetail() { pause = false; finish(); return pendingSignal.aborted; },
  failAudit() { auditAvailable = false; },
};
render();
