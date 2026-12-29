import "../../src/styles.css";
import "../../src/components/management/klic.css";
import "../../src/components/management/organization.css";
import "../../src/components/management/batchWatch.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { OnboardingQueue } from "../../src/components/management/OnboardingQueue.tsx";
import { FieldRecoveryQueue } from "../../src/components/management/FieldRecoveryQueue.tsx";
import { BatchHistory } from "../../src/components/management/BatchHistory.tsx";

const requests = [];
window.queueImeRequests = requests;

function unavailable(method) {
  return async (query, { scopeRevision, signal }) => {
    requests.push({ method, query, scopeRevision, hasSignal: signal instanceof AbortSignal });
    return { ok: false, error: { status: 503, code: "unavailable" } };
  };
}

const inventory = {
  listOnboarding: unavailable("listOnboarding"),
  listFieldRecovery: unavailable("listFieldRecovery"),
  listWatchBatches: unavailable("listWatchBatches"),
};
const session = {
  principal: { id: "fixture-admin", role: "admin" },
  organization: { id: "fixture-organization" },
  permissions: { organization: true },
  scope: { sites: [{ id: "fixture-site", label: "테스트 사업장" }] },
  scopeRevision: "fixture-scope",
};
const props = {
  inventory,
  session,
  onAccessError() {
    throw new Error("Unexpected queue access error");
  },
};

createRoot(document.getElementById("root")).render(createElement(
  "main",
  null,
  createElement("section", { "data-testid": "onboarding" }, createElement(OnboardingQueue, props)),
  createElement("section", { "data-testid": "field-queue" },
    createElement(FieldRecoveryQueue, { ...props, checking: false })),
  createElement("section", { "data-testid": "batch-history", className: "rm-batch-watch" },
    createElement(BatchHistory, {
      ...props,
      scopeRevision: session.scopeRevision,
      pending: false,
      unconfirmedId: null,
      resultId: "fixture-result",
      onDiscard() {},
      onOpen() {
        throw new Error("Unexpected batch result open");
      },
    })),
));
