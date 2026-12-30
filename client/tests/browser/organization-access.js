import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { readOrganizationAccess } from "../../management/organizationAccess.ts";
import {
  OrganizationAccess,
  OrganizationAccessProvider,
} from "../../src/components/management/OrganizationAccess.tsx";
import { OrganizationView } from "../../src/components/management/OrganizationView.tsx";
import "../../src/components/management/klic.css";

const language = new URLSearchParams(location.search).get("lang") === "ko" ? "ko" : "en";
document.documentElement.lang = language;
const root = createRoot(document.getElementById("root"));
const now = Date.now();
const alpha = "Member Alpha";
const beta = "Member Beta";
const gamma = "Member Gamma";
const baseSession = {
  organization: { id: "org-1", label: "Synthetic Org" },
  principal: { id: "user-1", label: "Reviewer One", role: "admin" },
  permissions: { clients: true, organization: true },
  scopeRevision: "rev-1",
  scope: { sites: [], groups: [], os: [] },
  syncedAt: new Date(now).toISOString(),
};
const rowA = {
  id: "row-1", label: alpha, role: "admin", siteCount: 137, groupCount: 211,
  permissions: ["member.read", "policy.release"],
};
const rowB = {
  id: "row-2", label: beta, role: "viewer", siteCount: 149, groupCount: 173,
  permissions: ["export"],
};
const rowC = {
  id: "row-3", label: gamma, role: "admin", siteCount: 131, groupCount: 139,
  permissions: ["device.read"],
};
const baseValue = {
  organizationId: "org-1", principalId: "user-1", scopeRevision: "rev-1",
  checkedAt: now - 1_000, directorySyncedAt: now - 10_000, rows: [rowA, rowB],
};
function assertAccepted(value, session = baseSession) {
  if (!readOrganizationAccess(value, session, Date.now())) {
    throw new Error("Expected a usable synthetic access review");
  }
}
function render(value, session = baseSession, refreshing = false, authFailure) {
  const view = language === "ko"
    ? createElement(OrganizationView, {
      organization: { kind: "ready", data: session, refreshing }, onRetry: () => {},
    })
    : createElement(OrganizationAccess, { session, language });
  flushSync(() => root.render(createElement(OrganizationAccessProvider, { value, authFailure }, view)));
}
function currentReview() {
  const time = Date.now();
  return { ...baseValue, checkedAt: time - 500, directorySyncedAt: time - 5_000 };
}
function fresh() {
  assertAccepted(baseValue);
  render(baseValue);
}
const changed = {
  role: { ...baseSession, principal: { ...baseSession.principal, role: "viewer" } },
  permission: { ...baseSession, permissions: { clients: true, organization: false } },
  principal: { ...baseSession, principal: { ...baseSession.principal, id: "user-2" } },
  revision: { ...baseSession, scopeRevision: "rev-2" },
  organization: { ...baseSession, organization: { ...baseSession.organization, id: "org-2" } },
};
// The valid row must stay hidden even if only the second row is malformed.
const withRow = patch => ({ ...baseValue, rows: [rowA, { ...rowB, ...patch }] });
const rejected = {
  empty: {},
  forged: { ...baseValue, authFailure: { status: 401, scopeRevision: "rev-1" } },
  extra: { ...baseValue, reviewerEmail: "hidden" },
  scope: { ...baseValue, scopeRevision: "rev-2" },
  times: { ...baseValue, directorySyncedAt: baseValue.checkedAt + 1 },
  zeroTime: { ...baseValue, checkedAt: 0 },
  stringTime: { ...baseValue, checkedAt: new Date(baseValue.checkedAt).toISOString() },
  fractional: { ...baseValue, directorySyncedAt: baseValue.checkedAt - 0.5 },
  id: { ...baseValue, organizationId: "org 1" },
  rows: { ...baseValue, rows: Array.from({ length: 201 }, (_, index) => ({ ...rowB, id: `row-${index}` })) },
  role: withRow({ role: "owner" }),
  count: withRow({ siteCount: -1 }),
  label: withRow({ label: 7 }),
  permission: withRow({ permissions: [7] }),
  unknownPermission: withRow({ permissions: ["clients.read"] }),
  future: { ...baseValue, checkedAt: now + 1 },
  rowExtra: withRow({ note: "hidden" }),
};
window.organizationAccessFixture = {
  fresh,
  change: name => {
    const session = changed[name];
    if (readOrganizationAccess(baseValue, session, Date.now()) !== null) {
      throw new Error(`Session change accepted: ${name}`);
    }
    render(baseValue, session);
  },
  refresh: () => render(baseValue, baseSession, true),
  reject: name => {
    const value = rejected[name];
    if (readOrganizationAccess(value, baseSession, Date.now()) !== null) throw new Error(`Malformed case accepted: ${name}`);
    render(value);
  },
  maxRows: () => Boolean(readOrganizationAccess({
    ...baseValue, rows: Array.from({ length: 200 }, (_, index) => ({ ...rowB, id: `row-${index}` })),
  }, baseSession, Date.now())),
  removed: () => render({ ...baseValue, rows: [rowB] }),
  current: () => render(currentReview()),
  absent: () => render(null),
  auth: status => render(currentReview(), baseSession, false, { status, scopeRevision: baseSession.scopeRevision }),
  hidden: name => render(null, changed[name], false, { status: 401, scopeRevision: baseSession.scopeRevision }),
  freshRead: (replacement = false) => {
    const session = replacement ? changed.revision : { ...changed.revision, principal: changed.principal.principal };
    const value = {
      ...currentReview(), principalId: session.principal.id, scopeRevision: session.scopeRevision, rows: [rowC],
    };
    assertAccepted(value, session);
    render(value, session);
  },
};
fresh();
