import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { ManagementShell } from "../../src/components/management/ManagementShell.tsx";
import { createInventory } from "../management/fixtures.ts";

const outage = {
  cause: "collection-outage",
  delayed: null,
  longUnreported: null,
  neverReported: null,
};
const entries = [
  {
    ...outage,
    site: { id: "primary-site-1", label: "합성 원본 서울" },
    registered: 20, affected: 20, lastConfirmedAt: "2026-12-25T00:26:00.000Z",
  },
  {
    ...outage,
    site: { id: "primary-site-2", label: "합성 원본 대전" },
    registered: 5, affected: 5, lastConfirmedAt: null,
  },
  {
    site: { id: "primary-site-3", label: "합성 원본 부산" },
    cause: "report-delay",
    registered: 10, affected: 6, lastConfirmedAt: null,
    delayed: 3, longUnreported: 2, neverReported: 1,
  },
];

const base = createInventory();
const inventory = {
  ...base,
  async listClients(query, request) {
    const result = await base.listClients(query, request);
    if (!result.ok) return result;
    return { ...result, data: { ...result.data, siteDiagnostics: entries } };
  },
};
const scenario = {
  session: "admin",
  scope: "primary",
  scopeRevision: "1",
  outage: false,
  fail: null,
  delayMs: 0,
};

createRoot(document.getElementById("root")).render(
  createElement(ManagementShell, { inventory, scenario }),
);
