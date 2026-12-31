import "../../src/styles.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { TailscaleAccounts } from "../../src/components/TailscaleAccounts";

const pending = [];
window.fixture = {
  calls: [],
  changed: 0,
  accounts: window.__RETE_TAILSCALE_ACCOUNTS__ ?? [],
  accountsError: false,
  resolve(value) {
    const item = pending.shift();
    if (!item) throw new Error("no pending Tailscale account mutation");
    item.resolve(value);
  },
  reject(message) {
    const item = pending.shift();
    if (!item) throw new Error("no pending Tailscale account mutation");
    item.reject(new Error(message ?? "private fixture diagnostic"));
  },
  pending() {
    return pending.length;
  },
};
window.__reteTailscaleInvoke = (cmd, args) => {
  window.fixture.calls.push({ cmd, args: args ?? null });
  if (cmd === "tailscale_accounts") {
    if (window.fixture.accountsError) return Promise.reject(new Error("private fixture diagnostic"));
    return Promise.resolve(window.fixture.accounts);
  }
  return new Promise((resolve, reject) => pending.push({ resolve, reject }));
};
const lang = navigator.language.startsWith("ko") ? "ko" : "en";
createRoot(document.getElementById("root")).render(
  createElement(TailscaleAccounts, {
    lang,
    onChanged() { window.fixture.changed += 1; },
  }),
);
