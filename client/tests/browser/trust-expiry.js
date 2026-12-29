import "../../src/styles.css";
import "../../src/components/management/klic.css";
import "../../src/components/management/organization.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { OrganizationTrustRollout } from "../../src/components/management/TrustRollout";
import { TRUST_ROLLOUT_STATUSES } from "../../src/components/management/trustRolloutTypes";

const scopeRevision = "fixture-scope";
const total = 22;
const reads = [];
const counts = Object.fromEntries(
  TRUST_ROLLOUT_STATUSES.map((status) => [status, status === "target" ? total : 0]),
);

const inventory = {
  async getTrustRollout(offset, { scopeRevision: requestedScope, status }) {
    if (requestedScope !== scopeRevision) throw new Error("Unexpected scope revision");
    reads.push(status === undefined ? { offset } : { offset, status });
    const asOf = Date.now();
    const matched = status === undefined ? undefined : counts[status];
    const items = Array.from({ length: Math.min(20, (matched ?? total) - offset) }, (_, index) => {
      const device = offset + index + 1;
      const age = device === total ? 120_001 : 0;
      return {
        id: `device-${String(device).padStart(2, "0")}`,
        site: "fixture-site",
        generation: 1,
        status: "target",
        receivedAt: new Date(asOf - age).toISOString(),
      };
    });
    return {
      ok: true,
      data: {
        scopeRevision, asOf: new Date(asOf).toISOString(),
        revision: 1, counts, total, offset, items,
        ...(status === undefined ? {} : { status, matched }),
      },
    };
  },
};

window.trustFixture = { reads };
createRoot(document.getElementById("root")).render(createElement(OrganizationTrustRollout, {
  inventory,
  account: { principal: { role: "admin" }, permissions: { organization: true }, scopeRevision },
  sessionKey: "fixture-session",
  checking: false,
  onAccessError() {
    throw new Error("Unexpected trust rollout access error");
  },
}));
