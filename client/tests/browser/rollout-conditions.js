import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { RolloutFollowupView } from "../../src/components/management/RolloutFollowupView.tsx";
import { rolloutFollowup } from "../../src/components/management/rolloutFollowup.ts";
import { stageKey } from "../../src/components/management/rolloutStageEvidence.ts";
import "../../src/components/management/klic.css";

const baselineAt = "2026-12-30T00:00:00.000Z";
const startedAt = "2026-12-30T00:01:00.000Z";
const asOf = "2026-12-30T00:16:00.000Z";
const excluded = new Set([0, 1, 2, 3, 4, 5, 6, 7]);
const failures = new Set([13, 33]);

function report(index, receivedAt, met) {
  return {
    id: `fixture-device-${index}`, generation: index + 2, os: "macos", status: "enough",
    preflight: {
      arch: excluded.has(index) ? "other" : "arm64",
      requiredMiB: 256, space: "enough", receivedAt, screen: "granted", input: "granted",
    },
    versionEvidence: {
      source: "desktop", version: met ? "2.0.0" : "1.0.0",
      target: "2.0.0", state: met ? "met" : "below", receivedAt,
    },
  };
}

const baseline = {
  scopeRevision: "fixture-scope", asOf: baselineAt,
  items: Array.from({ length: 120 }, (_, index) => report(index, baselineAt, false)),
};
const current = {
  ...baseline, asOf,
  items: baseline.items.map((_, index) => report(index, asOf, !excluded.has(index) && !failures.has(index))),
};
const result = rolloutFollowup(baseline, current);
if (!result) throw new Error("Fixture candidate reports were rejected");

const installationEvidence = new Map();
if (location.hash === "#installation-evidence") {
  for (const [index, row] of result.rows.entries()) {
    const key = stageKey(row);
    if (!installationEvidence.has(key)) installationEvidence.set(key, { approvedAt: baselineAt, devices: [] });
    installationEvidence.get(key).devices.push({
      id: row.id, generation: row.generation, startedAt, finishedAt: asOf,
      outcome: failures.has(index + excluded.size) ? "failed" : "recovered",
    });
  }
}

createRoot(document.getElementById("root")).render(
  createElement(RolloutFollowupView, { result, installationEvidence }),
);
