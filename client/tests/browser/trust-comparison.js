import "../../src/styles.css";
import "../../src/components/management/klic.css";
import "../../src/components/management/organization.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { OrganizationTrustRollout } from "../../src/components/management/TrustRollout";
import { TRUST_ROLLOUT_STATUSES } from "../../src/components/management/trustRolloutTypes";

const scopeRevision = "fixture-scope";
const reads = [];
const devices = new Map(["device-01", "device-010"].map(id => [id, {
  id, site: "fixture-site", generation: 1, status: "previous",
  receivedAt: new Date(Date.now() - (id === "device-01" ? 165_000 : 1_000)).toISOString(),
}]));

const inventory = {
  async getTrustRollout(offset, { scopeRevision: requestedScope, status, device }) {
    if (requestedScope !== scopeRevision) throw new Error("Unexpected scope revision");
    if (device !== undefined && (offset !== 0 || status !== undefined)) {
      throw new Error("Unexpected exact-device query");
    }
    const selection = device !== undefined ? { device } : status !== undefined ? { status } : {};
    reads.push({ offset, ...selection });

    const rows = [...devices.values()];
    const counts = Object.fromEntries(TRUST_ROLLOUT_STATUSES.map(key => [key, 0]));
    for (const row of rows) counts[row.status] += 1;
    const matching = device !== undefined
      ? rows.filter(row => row.id === device)
      : rows.filter(row => status === undefined || row.status === status);

    return {
      ok: true,
      data: {
        scopeRevision, asOf: new Date().toISOString(), revision: 1,
        total: rows.length, counts, offset, items: matching.slice(offset, offset + 20),
        ...selection,
        ...(device === undefined && status === undefined ? {} : { matched: matching.length }),
      },
    };
  },
};

window.trustFixture = {
  reads,
  report({ id, generation, status }) {
    const row = devices.get(id);
    if (!row) throw new Error("Unknown fixture device");
    devices.set(id, { ...row, generation, status, receivedAt: new Date().toISOString() });
  },
};

createRoot(document.getElementById("root")).render(createElement(OrganizationTrustRollout, {
  inventory,
  account: { principal: { role: "admin" }, permissions: { organization: true }, scopeRevision },
  sessionKey: "fixture-session",
  checking: false,
  onAccessError() {
    throw new Error("Unexpected trust rollout access error");
  },
}));
