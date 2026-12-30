import { createElement as h } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { OrganizationView } from "../../../src/components/management/OrganizationView.tsx";
import { DeviceProvider } from "../../../src/components/management/scopedDevices/DevicePanel.tsx";
import "../../../src/components/management/klic.css";

document.documentElement.lang = new URLSearchParams(location.search).get("lang");
const root = createRoot(document.getElementById("root"));
const commands = [];
const responses = [];
let session;
let replacement;
let release;
let hold = false;
let deliveredStatus = null;

const transport = {
  async request(command, signal) {
    commands.push({ ...command });
    const deferred = hold;
    hold = false;
    const gate = deferred && new Promise(resolve => { release = resolve; });
    let response;
    if (replacement) {
      response = { status: 200, body: { ...replacement, checkedAt: Date.now() } };
    } else {
      response = await window.requestScopedDevice(command);
    }
    responses.push(response.status);
    // Deliberately deliver the old denial even if its signal was aborted.
    if (gate) {
      await gate;
      deliveredStatus = { status: response.status, aborted: signal.aborted };
    }
    if (response.status !== 200) throw { status: response.status };
    return response.body;
  },
};

function bind(snapshot) {
  session = {
    organization: { id: snapshot.organizationId, label: "Synthetic Org" },
    principal: { id: snapshot.principalId, label: "Synthetic Admin", role: "admin" },
    scopeRevision: snapshot.scopeRevision,
    permissions: { clients: true, organization: true },
    scope: {
      sites: [{ id: "s1", label: "s1" }],
      groups: [{ id: "group-1", label: "group-1", siteId: "s1" }],
      os: [],
    },
    syncedAt: new Date().toISOString(),
  };
}

function mount(options = {}) {
  const { provider = true, refreshing = false, role = "admin", clients = true, organization = true } = options;
  const data = {
    ...session, principal: { ...session.principal, role }, permissions: { clients, organization },
  };
  const view = h(OrganizationView, {
    organization: { kind: "ready", data, refreshing }, onRetry: () => {},
  });
  flushSync(() => root.render(provider ? h(DeviceProvider, { transport }, view) : view));
}

window.devices = {
  bind, mount, commands, responses,
  delay: () => { hold = true; },
  pending: () => Boolean(release),
  release: () => { release(); release = undefined; },
  delivered: () => deliveredStatus,
  replace(snapshot) {
    replacement = snapshot;
    bind(snapshot);
    mount();
  },
};
