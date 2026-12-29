import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { InstallationReview } from "../../src/components/management/InstallationReview.tsx";
import "../../src/styles.css";
import "../../src/components/management/onboarding.css";
import "../../src/components/management/assetLookup.css";

const asOf = "2026-12-30T00:00:00.000Z";
const siteId = "fixture-site";
const generation = 2;
const data = {
  id: "fixture-installation", scopeRevision: "fixture-scope", asOf,
  record: {
    kind: "active", siteId, generation, name: "SyntheticInstallation".repeat(12),
    event: "registered", recordedAt: asOf, lastReportAt: null, suspended: true, collectionOutage: true,
  },
};

function event(revision, action, state, kind = "operator-attestation") {
  return {
    revision, action, state, operationId: `00000000-0000-4000-8000-00000000000${revision}`,
    proof: { kind, reference: `10000000-0000-4000-8000-00000000000${revision}` },
  };
}

const pending = [
  event(3, "request-physical-check", "awaiting-physical-check"),
  event(2, "mark-lost", "lost"),
  event(1, "pause", "paused"),
];
const evidence = { id: data.id, scopeRevision: data.scopeRevision, siteId, generation, asOf, events: pending };
const root = createRoot(document.getElementById("root"));

window.showRetirementFixture = (language, scenario) => {
  document.documentElement.lang = language;
  const records = {
    registry: { kind: "retired", siteId, generation, retiredAt: asOf },
    absent: null,
  };
  const fixtures = {
    pending: evidence,
    retired: {
      ...evidence,
      events: [event(5, "retire", "retired"), event(4, "record-removal", "removed", "removal-attestation"), ...pending],
    },
    stale: { ...evidence, generation: 1 },
    foreign: { ...evidence, scopeRevision: "foreign-scope" },
    invalid: { ...evidence, events: [event(1, "retire", "retired")] },
  };
  root.render(createElement(InstallationReview, {
    data: Object.hasOwn(records, scenario) ? { ...data, record: records[scenario] } : data,
    expected: generation,
    timelineLanguage: language,
    testRetirementEvidence: fixtures[scenario],
  }));
};
