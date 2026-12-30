import { createElement as h, useLayoutEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { OrganizationView } from "../../src/components/management/OrganizationView.tsx";
import { useTeamSnapshot } from "../../src/components/management/teams/useTeamSnapshot.ts";
import { TeamProvider } from "../../src/components/management/teams/TeamPanel.tsx";
import "../../src/components/management/klic.css";

document.documentElement.lang = new URLSearchParams(location.search).get("lang");
const root = createRoot(document.getElementById("root"));
const initial = {
  organization: { id: "org-1", label: "Synthetic Org" },
  principal: { id: "admin-1", label: "Synthetic Admin", role: "admin" },
  permissions: { clients: true, organization: true },
  scopeRevision: "rev-1",
  scope: { sites: [], groups: [], os: [] },
  syncedAt: new Date().toISOString(),
};
const teams = [
  { id: "red", label: "Red Team" }, { id: "ruby", label: "Red Team" }, { id: "blue", label: "Blue Team" },
];
function row(id, label, teamId, eligibleTeamIds) {
  return { id, label, alias: null, teamId, eligibleTeamIds };
}

let session = initial;
let rows = [
  row("alpha", "Member Alpha", null, ["red", "ruby"]),
  row("gamma", "Member Alpha", "ruby", ["ruby"]),
  row("beta", "Member Beta", "blue", ["blue"]),
];
let version = 1;
let permissions = { canAssign: true, canEdit: true };
let failure = null;
let deferSave = false;
let releaseSave;
const commands = [];

function snapshot() {
  const checkedAt = Date.now();
  return {
    organizationId: session.organization.id, principalId: session.principal.id,
    scopeRevision: session.scopeRevision, version: `v${version}`,
    checkedAt, directorySyncedAt: checkedAt - 1000, ...permissions, teams, rows,
  };
}

const transport = {
  async load() { return snapshot(); },
  async save(command) {
    commands.push(command);
    const delay = deferSave && new Promise(resolve => { releaseSave = resolve; });
    if (failure !== null || command.version !== `v${version}`) {
      const status = failure ?? 409;
      failure = null;
      if (delay) await delay;
      throw Object.assign(new Error("Synthetic rejection"), { status });
    }
    rows = rows.map(member => member.id !== command.memberId ? member : {
      ...member, ...(command.action === "assign" ? { teamId: command.teamId } : { alias: command.alias }),
    });
    version += 1;
    const result = snapshot();
    if (delay) await delay;
    return result;
  },
};

function render(provider = true, refreshing = false) {
  const view = h(OrganizationView, {
    organization: { kind: "ready", data: session, refreshing }, onRetry: () => {},
  });
  flushSync(() => root.render(provider ? h(TeamProvider, { transport }, view) : view));
}

function requireCase(ok, message) {
  if (!ok) throw new Error(message);
}

async function checkCallbacks() {
  let view, payload = snapshot(), saves = 0, loads = 0, rejectSave;
  const source = {
    async load() { loads++; return payload; },
    save() { saves++; return new Promise((_, reject) => { rejectSave = reject; }); },
  };
  function Probe({ scope }) {
    const result = useTeamSnapshot(source, scope);
    useLayoutEffect(() => { view = result; });
    return null;
  }
  async function waitFor(status) {
    for (let frame = 0; frame < 100; frame++) {
      if (view?.status === status) return;
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
    throw new Error("Missing team state " + status);
  }
  const target = {
    organizationId: "org-1", principalId: "admin-1", scopeRevision: "rev-1",
    version: "v1", memberId: "alpha",
  };
  const command = { ...target, action: "assign", teamId: "red" };
  flushSync(() => root.render(h(Probe, { scope: initial })));
  await waitFor("ready");
  const first = view;
  flushSync(() => { first.reload(); void first.save(command); first.reload(); });
  await waitFor("ready");
  void first.save(command);
  void view.save({ ...command, memberId: "missing" });
  void view.save({ ...command, teamId: "blue" });
  void view.save({ ...command, version: "other" });
  requireCase(saves === 0 && loads === 2, "Reload or command guard failed");
  const previous = view;
  const scope = { ...initial, scopeRevision: "rev-2" };
  payload = { ...snapshot(), scopeRevision: scope.scopeRevision, canAssign: false, canEdit: false };
  flushSync(() => root.render(h(Probe, { scope })));
  await waitFor("ready");
  void previous.save(command);
  const next = { ...command, scopeRevision: scope.scopeRevision };
  void view.save(next);
  void view.save({ ...target, scopeRevision: scope.scopeRevision, action: "edit", alias: "Denied" });
  requireCase(saves === 0, "Scope or grants bypassed");
  for (const invalid of [{ eligibleTeamIds: [] }, { label: "A\ud800" }, { alias: "A\ufe0f" }]) {
    payload = { ...payload, rows: [{ ...rows[0], ...invalid }] };
    flushSync(() => view.reload());
    await waitFor("unavailable");
    requireCase(!view.snapshot, "Invalid roster exposed");
  }
  payload = { ...snapshot(), scopeRevision: scope.scopeRevision };
  flushSync(() => view.reload());
  await waitFor("ready");
  const ready = view, count = loads;
  const pending = ready.save(next);
  void ready.save(next);
  ready.reload();
  await waitFor("saving");
  view.reload();
  requireCase(!view.snapshot && saves === 1 && loads === count, "Concurrent request or exposed roster");
  const now = Date.now;
  try {
    Date.now = () => payload.directorySyncedAt + 300000;
    flushSync(() => window.dispatchEvent(new Event("focus")));
    await waitFor("expired");
    void ready.save(next);
    rejectSave({ status: 403 });
    await pending;
    await new Promise(resolve => requestAnimationFrame(resolve));
    requireCase(view.status === "expired" && !view.snapshot && saves === 1, "Late failure changed expired state");
  } finally {
    Date.now = now;
    render(false);
  }
}

window.teamFixture = {
  commands, mount: render, checkCallbacks,
  checkIdentity() {
    const get = id => document.querySelector('[data-testid="' + id + '"]');
    const description = document.getElementById(get("team-confirm").getAttribute("aria-describedby"));
    for (const id of ["alpha", "gamma"]) {
      requireCase(get("team-row-" + id).innerText.includes("Member Alpha (" + id + ")"), "Missing member ID");
    }
    for (const id of ["red", "ruby"]) {
      for (const select of ["team-choice-alpha", "team-filter"]) {
        requireCase(get(select).querySelector('[value="' + id + '"]').text === "Red Team (" + id + ")", "Missing team ID");
      }
    }
    requireCase(description.innerText.includes("Member Alpha (alpha)") &&
      description.innerText.includes("Red Team (red)"), "Ambiguous confirmation");
  },
  permissions(canAssign, canEdit) {
    render(false);
    permissions = { canAssign, canEdit };
    render();
  },
  conflict() {
    version += 1;
    rows = [row("fresh", "Fresh Member", null, ["red"])];
  },
  fail(status) { failure = status; },
  delay() { deferSave = true; },
  pending() {
    if (!releaseSave) return false;
    requireCase(!document.querySelector('[data-testid="team-panel"] :is(input, select, li, .org-teams__confirm)') &&
      document.querySelector('[data-testid="team-reload"]').disabled, "Pending roster exposed");
    return true;
  },
  replace() {
    session = { ...initial, principal: { ...initial.principal, id: "admin-2" }, scopeRevision: "rev-2" };
    rows = [row("replacement", "Replacement Member", null, ["red"])];
    render();
  },
  async release() {
    releaseSave();
    releaseSave = undefined;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  },
};
render(false);
