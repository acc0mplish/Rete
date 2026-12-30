import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { readOrganizationAccess } from "../../management/organizationAccess.ts";
import { OrganizationAccessProvider } from "../../src/components/management/OrganizationAccess.tsx";
import { OrganizationView } from "../../src/components/management/OrganizationView.tsx";
import "../../src/components/management/klic.css";

const root = createRoot(document.getElementById("root"));

/** @returns {import("../../src/components/management/contracts.ts").ManagementSession} */
function syntheticSession(review) {
  return {
    organization: { id: review.organizationId, label: "Synthetic organization" },
    principal: { id: review.principalId, label: "Synthetic reviewer", role: "admin" },
    permissions: { clients: true, organization: true },
    scopeRevision: review.scopeRevision,
    scope: { sites: [], groups: [], os: [] },
    syncedAt: new Date(review.directorySyncedAt).toISOString(),
  };
}

function render(value, organization, authFailure) {
  flushSync(() => root.render(createElement(OrganizationAccessProvider, { value, authFailure },
    createElement(OrganizationView, { organization, onRetry: () => {} }),
  )));
}

const find = id => document.querySelector(`[data-testid="${id}"]`);
const reviewRows = () => [...document.querySelectorAll('[data-testid="organization-access-row"]')];

function ready(session) {
  return { kind: "ready", data: session, refreshing: false };
}

function showsReview(review) {
  const session = syntheticSession(review);
  if (!readOrganizationAccess(review, session, Date.now())) return false;
  render(review, ready(session));
  const panel = find("organization-access");
  const rows = reviewRows();
  return Boolean(
    find("org-target-members")?.contains(panel) &&
    find("organization-access-status")?.dataset.state === "fresh" &&
    rows.length === review.rows.length &&
    rows.every((element, index) => {
      const row = review.rows[index];
      const counts = `\uC0AC\uC5C5\uC7A5 ${row.siteCount} \u00B7 \uADF8\uB8F9 ${row.groupCount}`;
      return element.getClientRects().length > 0 &&
        element.querySelector(".org-access__principal strong")?.textContent === row.label &&
        element.querySelector(".org-access__scopes")?.textContent === counts;
    }),
  );
}

function hidesRows() {
  return !find("organization-access-rows") && reviewRows().length === 0;
}

window.organizationAccessTransport = {
  initial: ({ review }) => showsReview(review),
  forbidden: ({ review }) => {
    render(review, ready(syntheticSession(review)), { status: 403 });
    return hidesRows() && find("organization-access-status")?.dataset.state === "denied";
  },
  expiredLogin: ({ review, revoked }) => {
    if (revoked !== true) return false;
    const session = syntheticSession(review);
    render(null, ready(session), { status: 401, scopeRevision: session.scopeRevision });
    return hidesRows() && find("organization-access-status")?.dataset.state === "login";
  },
  replay: ({ review }) => {
    render(review, ready(syntheticSession(review)));
    return hidesRows() && find("organization-access-status")?.dataset.state === "login";
  },
  revoked: ({ review, revoked }) => {
    if (revoked !== true) return false;
    render(review, { kind: "error", error: { status: 401, code: "unauthorized" } });
    return Boolean(find("organization")?.querySelector('[role="alert"]')) &&
      !find("organization-access") && hidesRows();
  },
  oldRevision: ({ review, replacement }) => {
    const session = syntheticSession(replacement);
    if (readOrganizationAccess(review, session, Date.now()) !== null) return false;
    render(review, ready(session));
    return hidesRows() && find("organization-access-status")?.dataset.state === "changed";
  },
  replacement: ({ replacement }) => showsReview(replacement),
};
