import "../../src/styles.css";
import "../../src/components/management/klic.css";
import "../../src/components/management/organization.css";
import "../../src/components/management/groupHealth.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { GroupChanges } from "../../src/components/management/GroupChanges.tsx";
import { GroupPreflight } from "../../src/components/management/GroupPreflight.tsx";
import { GroupRecoveries } from "../../src/components/management/GroupRecoveries.tsx";

const requests = [];
window.groupImeFixture = { requests };

function unavailable(method) {
  return async (query, { scopeRevision, signal }) => {
    requests.push({ method, query, scopeRevision, hasSignal: signal instanceof AbortSignal });
    return { ok: false, error: { status: 503, code: "unavailable" } };
  };
}

const props = {
  inventory: {
    getGroupChanges: unavailable("getGroupChanges"),
    getGroupPreflight: unavailable("getGroupPreflight"),
    getGroupRecoveries: unavailable("getGroupRecoveries"),
  },
  scope: { siteId: "fixture-site", groupId: "fixture-group" },
  scopeRevision: "fixture-scope",
  onAccessError() {
    throw new Error("Unexpected group access error");
  },
  onScopeMissing() {
    throw new Error("Unexpected missing group scope");
  },
};

createRoot(document.getElementById("root")).render(createElement(
  "main",
  { className: "group-health" },
  createElement("section", { "data-testid": "group-changes" }, createElement(GroupChanges, props)),
  createElement("section", { "data-testid": "group-preflight" }, createElement(GroupPreflight, props)),
  createElement("section", { "data-testid": "group-recovery" }, createElement(GroupRecoveries, props)),
));
