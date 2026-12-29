import "../../src/components/management/klic.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { addressBookScopeKey } from "../../management/addressBookAccess.ts";
import { AddressBookTrash } from "../../src/components/management/AddressBookTrash.tsx";

const start = Date.UTC(2026, 11, 30);
const main = {
  relayId: "synthetic-relay-a", code: "1234", binding: "10000000-0000-4000-8000-000000000001",
  siteId: "west", groupId: null, generation: 1, scopeEpoch: 2, editVersion: "a".repeat(64),
  recoverUntil: start + 60_000, alias: "Synthetic recovery item with long label",
  session: "fixture-session-secret", control: "fixture-control-secret",
};
const neighbor = {
  ...main, relayId: "synthetic-relay-b", binding: "10000000-0000-4000-8000-000000000002",
  alias: "Other relay",
};
const expired = { ...main, code: "5678", alias: "Expired item", recoverUntil: start };
const hidden = { ...main, code: "9876", siteId: "east", alias: "Out of scope item" };
const initial = {
  scope: {
    accountInstance: "login-one", organizationId: "synthetic-org", memberId: "synthetic-admin",
    scopeRevision: "revision", siteIds: ["west"],
  },
  records: [main, neighbor, expired, hidden],
  verifiedLabels: new WeakMap([
    [main, "Synthetic recovery item with long label"], [neighbor, "Other relay"], [expired, "Expired item"],
  ]),
};
const root = createRoot(document.getElementById("root"));
let snapshot = initial;
const calls = [];

function render() {
  root.render(createElement(AddressBookTrash, {
    snapshot,
    readCurrent: () => snapshot,
    invalidateScope(key) {
      if (snapshot && addressBookScopeKey(snapshot.scope) === key) {
        snapshot = null;
        render();
      }
    },
    now: () => start,
    restore: (command, context) => new Promise((resolve, reject) => {
      calls.push({ command, context, resolve, reject });
    }),
  }));
}

window.addressBookFixture = {
  collideAliases() {
    const first = { ...main, alias: "Desk 5678" };
    const second = { ...neighbor, alias: "Desk 5\u200b6-78" };
    snapshot = { ...initial, records: [first, second, expired, hidden],
      verifiedLabels: new WeakMap([[first, first.alias], [second, second.alias], [expired, expired.alias]]),
    };
    flushSync(render);
  },
  removeExpired() {
    snapshot = { ...snapshot, records: snapshot.records.slice(0, 2).reverse() };
    flushSync(render);
  },
  crossFields() {
    const first = { ...main, session: "Private Name", alias: "Remote Key" };
    const second = { ...neighbor, alias: "Remote Access" };
    snapshot = { ...initial, records: [first, second, { ...expired, code: "RemoteKey", alias: "Unknown Name" },
      { ...hidden, controls: second.alias }],
      verifiedLabels: new WeakMap([[first, first.alias], [second, second.alias]]),
    };
    flushSync(render);
  },
  cleared: () => snapshot === null,
  project(scopeRevision) {
    snapshot = { ...initial, scope: { ...initial.scope, accountInstance: "login-two", scopeRevision } };
    flushSync(render);
  },
  calls: () => calls.map(({ command, context }) => ({
    relay: command.target.relayId, version: command.editVersion,
    account: context.accountInstance, aborted: context.signal.aborted,
  })),
  replaceAccount() {
    snapshot = { ...initial, scope: { ...initial.scope, accountInstance: "login-two" } };
    render();
  },
  moveBeforeConfirm() {
    snapshot = { ...snapshot, records: [{ ...main, siteId: "east", scopeEpoch: 3 }, neighbor, expired] };
  },
  reloadInitial() {
    snapshot = { ...initial, scope: { ...initial.scope } };
    flushSync(render);
  },
  reload() {
    snapshot = { ...initial, scope: snapshot.scope };
    render();
  },
  finish(index, status) {
    const call = calls[index];
    if (status) call.reject({ status });
    else {
      if (!call.context.signal.aborted) {
        const { relayId, code } = call.command.target;
        snapshot = { ...snapshot, records: snapshot.records.filter(row => row.relayId !== relayId || row.code !== code) };
        render();
      }
      call.resolve({ scopeEpoch: call.command.target.scopeEpoch + 1, editVersion: "c".repeat(64) });
    }
  },
  revoke() {
    snapshot = null;
    render();
  },
};

render();
