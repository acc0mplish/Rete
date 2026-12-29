import "../../src/styles.css";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { SupportRecheck } from "../../src/components/management/SupportRecheck.tsx";

const receipt = "2026-12-30T00:00:00.000Z";
const missing = { kind: "missing", observedAt: null, reason: "not-collected" };
const baseline = {
  id: "private-fixture-device", name: "private-fixture-name", site: { id: "fixture", label: "private-fixture-site" },
  owner: "private-fixture-owner", alias: null, group: null, os: "macos", version: "1",
  lastReportAt: receipt, reportState: "normal", collectionOutage: null,
  enrollment: { generation: 1, events: [] },
  profile: missing, lastError: missing, history: missing, capabilities: [],
  preflight: {
    receivedAt: receipt, arch: "arm64", requiredMiB: 256, space: "enough", screen: "granted", input: "granted",
  },
};
const withPolicy = {
  ...baseline,
  reportControl: { id: baseline.id, generation: 1, revision: "same", suspended: false, events: [] },
  policyEvidence: {
    terminal: { receivedAt: receipt, version: 2, local: "allow", effective: "allow" },
    "clipboard.text-image": null,
  },
};
const root = createRoot(document.getElementById("root"));
let device = baseline;
let requests = 0;

function update(next, refreshing) {
  device = next;
  flushSync(() => root.render(createElement("div", { className: "mgmt-detail" },
    createElement(SupportRecheck, { device, refreshing, onRefresh }),
  )));
}

function onRefresh() {
  requests += 1;
  update(device, true);
}

window.supportCheckpointFixture = {
  requests: () => requests,
  reset: () => update(baseline, false),
  showPolicy: () => update(withPolicy, false),
  withdrawPolicy: () => {
    const next = { ...withPolicy };
    delete next.policyEvidence;
    update(next, true);
  },
  changePolicy: () => update({ ...withPolicy, policyEvidence: {
    ...withPolicy.policyEvidence, terminal: { ...withPolicy.policyEvidence.terminal, effective: "deny" },
  } }, true),
  restorePolicy: () => update({ ...withPolicy }, true),
  finishPolicy: () => update({ ...withPolicy }, false),
  conflict: () => update({ ...baseline, preflight: { ...baseline.preflight, screen: "denied" } }, false),
  switchWhileWaiting: () => update({ ...baseline, enrollment: { generation: 2, events: [] } }, true),
  delayWhileWaiting: () => update({ ...baseline, reportState: "delayed" }, true),
  finish: () => {
    const receivedAt = "2026-12-30T00:01:00.000Z";
    update({ ...baseline, lastReportAt: receivedAt, preflight: { ...baseline.preflight, receivedAt } }, false);
  },
};

update(baseline, false);
