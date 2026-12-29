import "../../src/styles.css";
import { createElement as h } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { SettingsBackup } from "../../src/components/SettingsBackup";
import { LocalToolSettings } from "../../src/components/LocalToolSettings";
import { openBackup } from "../../src/lib/backup-crypto";
import { createLocalToolPreferences, localToolPreferences } from "../../src/lib/local-tool-preferences";
import { store } from "../../src/lib/store";
import { createToolbarPreferences, toolbarPreferences } from "../../src/lib/toolbar-preferences";

const passphrase = "synthetic-backup-passphrase", wrong = "synthetic-wrong-passphrase";
const sourceToolbar = { autoHide: false, stats: true, encoder: false };
const targetToolbar = { autoHide: true, stats: false, encoder: true };
const server = "synthetic-relay.invalid";
const marker = "synthetic-private";
const fit = { mode: "localFit" };
const scale = (percent) => ({ mode: "native", percent });

function device(code, key, lastUsed, viewStyle, alias) {
  return {
    server, code, alias, name: marker + "-hostname", os: "linux",
    hostKey: key.repeat(64), lastUsed, viewStyle,
    resume: Array(16).fill(42), quality: { drawCursor: true },
    modifierMode: "strict", autoPrivacy: true, autoHostMute: true,
  };
}

const source = [
  device("910001", "a", 30, fit, marker + "-source-alias"),
  device("910002", "b", 20, scale(200), marker + "-missing-alias"),
];
const target = [
  device("920001", "a", 30, scale(75), "Existing match"),
  device("910002", "c", 20, scale(100), "Same code, different key"),
];
const forbidden = [passphrase, wrong, marker, server, ...[...source, ...target].flatMap(({ code, hostKey }) => [code, hostKey])];
const copy = {
  en: ["Encrypted settings backup", "Review settings to restore", "Download requested.",
    "Could not transfer the backup.", "Enter a valid passphrase", "Settings changed.", "Selected settings applied."],
  ko: ["암호화된 설정 백업", "복원할 설정 검토", "다운로드를 요청했습니다.",
    "백업을 처리하지 못했습니다.", "올바른 암호를 입력하세요.", "설정이 바뀌었습니다.", "선택한 설정을 적용했습니다."],
};

const root = createRoot(document.getElementById("root"));
const saves = [];
let baseline, storageBaseline, lang;
let leaked = false;
const secretIn = (text) => forbidden.some((value) => text.includes(value));
const observer = new MutationObserver((records) => {
  leaked ||= secretIn(document.body.textContent)
    || records.some((record) => secretIn(record.oldValue ?? "")
      || [...record.addedNodes, ...record.removedNodes].some((node) => secretIn(node.textContent ?? "")));
});
observer.observe(document.body, { subtree: true, childList: true, characterData: true, characterDataOldValue: true });

const toolbar = toolbarPreferences(), consent = localToolPreferences(), otherTab = createLocalToolPreferences(localStorage);
const listeners = new Set();
const session = {
  id: "synthetic", kind: "desktop", state: "live", sid: 1, mode: "viewOnly", viewOnlyLocked: false, server, code: "900000",
  subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  setVisible() {}, setForeground() {},
  dispose() { listeners.clear(); },
};
const alternate = "second.invalid";
const toolbarKey = "rete.toolbarPreferences.v1";
const transport = window.backupDesktopFixture;
transport.serverSettings = { open: () => ({
  serverStatus: async () => ({ state: "connected" }), onServerStatus: () => () => {},
  onHostOnline: () => () => {}, dispose() {},
}) };
transport.saveDevices = async (rows) => { saves.push(structuredClone(rows)); };

function render(key) {
  root.render(h("div", { className: "app" },
    h("div", { className: "settings" }, h("div", { className: "settings-body" },
      h("div", { className: "settings-page" }, h("div", { className: "group" },
        h("div", { className: "rows" }, h(LocalToolSettings, { lang }), h(SettingsBackup, { key, lang }))))))));
}

const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
async function toggle(action) {
  if (action !== "disable") flushSync(() => root.render(h(LocalToolSettings, { lang })));
  const input = document.querySelector('[data-testid="local-tool-backup"]');
  const before = consent.backupApproval();
  await navigator.locks.request(toolbarKey, () => {
    flushSync(() => input.click());
    if (!input.disabled || consent.backupApproval() !== before) throw Error("toggle skipped queue");
    if (action === "cancel") flushSync(() => input.parentElement.querySelector("button").click());
    if (action === "unmount") flushSync(() => root.render(null));
  });
  await navigator.locks.request(toolbarKey, () => true);
  if (action === "disable" ? consent.get("ui.backup") : action && consent.backupApproval() !== before) throw Error("toggle");
}

async function expectedRef(key) {
  const bytes = new TextEncoder().encode("rete.backup.device-ref.v1\0" + key);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

window.backupFixture = {
  copy, forbidden, passphrase, wrong,
  async prepare(language, exporting) {
    lang = language;
    const preferences = exporting ? sourceToolbar : targetToolbar;
    if (!await toolbar.set(preferences)) return false;
    flushSync(() => {
      store.configureServers({ brandId: null, server, lang }, {
        server, fingerprint: "", relays: [{ name: "Second", server: alternate, fingerprint: "" }],
      });
      store.setDevices(exporting ? source : target, true);
    });
    if (consent.set("ui.backup", !consent.get("ui.backup"))) throw Error("direct setter");
    if (exporting) for (const action of ["cancel", "unmount"]) await toggle(action);
    if (!consent.get("ui.backup")) await toggle();
    if (!consent.backupApproval()) throw Error("disabled");
    flushSync(() => render(exporting ? "source" : "target"));
    baseline = store.get().devices;
    storageBaseline = localStorage.getItem(toolbarKey);
    return isSecureContext && transport.kind === "desktop" && equal(toolbar.get(), preferences);
  },
  async contentsAreScoped(bytes) {
    const result = await openBackup(Uint8Array.from(bytes), passphrase);
    return equal(result, {
      version: 1, toolbar: sourceToolbar,
      devices: [{ ref: await expectedRef(source[0].hostKey), view: -1 }, { ref: await expectedRef(source[1].hostKey), view: 200 }],
    });
  },
  noWrites(stale = false) {
    const expected = stale ? targetToolbar : JSON.parse(storageBaseline);
    return store.get().devices === baseline && equal(toolbar.get(), expected) &&
      localStorage.getItem(toolbarKey) === storageBaseline && saves.length === 0;
  },
  interruptDownload() {
    store.add(session);
    document.querySelector('[data-testid="backup-download"]').click();
    for (const sid of [2, 1]) { session.sid = sid; listeners.forEach(fn => fn()); }
  },
  async invalidate(mode) {
    if (mode === "locked") {
      await navigator.locks.request(toolbarKey, () => {
        document.querySelector('[data-testid="backup-confirm"]').click();
        return window.backupFixture.invalidate("permission");
      });
      return navigator.locks.request(toolbarKey, () => true);
    }
    if (mode === "toolbar-event") {
      if (!toolbar.refresh().stats || !await toolbar.set(targetToolbar) || !await toolbar.set({ ...targetToolbar, stats: true })) throw Error("toolbar event");
      return;
    }
    if (mode === "toolbar" || mode === "toolbar-aba") {
      const other = createToolbarPreferences(localStorage);
      if (!await other.set({ ...targetToolbar, stats: true })) throw Error("toolbar");
      if (mode === "toolbar-aba" && !await other.set(targetToolbar)) throw Error("toolbar ABA");
      storageBaseline = localStorage.getItem(toolbarKey);
      document.querySelector('[data-testid="backup-confirm"]').click();
      return;
    }
    if (mode === "renew" && (!await otherTab.setBackup(false) || !await otherTab.setBackup(true))) throw Error("renew");
    if (mode === "disabled") return toggle("disable");
    const changed = [...baseline];
    flushSync(() => {
      if (mode === "stale") store.setDevices(changed);
      else if (mode === "remove") store.remove(session.id);
      else if (mode === "mode" || mode === "permission") {
        const key = mode === "mode" ? "mode" : "viewOnlyLocked";
        for (const value of [mode === "mode" ? "desktop" : true, session[key]]) {
          session[key] = value;
          listeners.forEach(fn => fn());
        }
      } else if (mode === "relay") {
        store.selectServer(alternate);
        store.selectServer(server);
      } else if (mode === "renew") {
        document.querySelector('[data-testid="backup-confirm"]').click();
        consent.refresh();
      } else if (mode === "queued") {
        window.dispatchEvent(new StorageEvent("storage", {
          key: "rete.ui.backup.v1", newValue: "0", storageArea: localStorage,
        }));
      } else throw Error("unknown mode");
    });
    if (mode === "stale") baseline = changed;
  },
  rerenderDisabled: () => flushSync(() => root.render(null)),
  applied() {
    const rows = store.get().devices;
    const expected = [{ ...target[0], viewStyle: fit }, target[1]];
    const persisted = expected.map(({ modifierMode: _memoryOnly, ...row }) => row);
    return equal(rows, expected) && rows[1] === target[1] && rows[0].resume === target[0].resume &&
      rows[0].quality === target[0].quality && equal(toolbar.get(), sourceToolbar) &&
      equal(JSON.parse(localStorage.getItem(toolbarKey)), sourceToolbar) &&
      equal(saves, [persisted]);
  },
  clean(width) {
    return !leaked && !secretIn(document.body.textContent) && innerWidth === width &&
      document.documentElement.scrollWidth <= width && document.body.scrollWidth <= width;
  },
};
