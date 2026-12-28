import { useCallback, useSyncExternalStore } from "react";
import { api } from "../lib/api";
import { deviceTitle, fmtCode, type DeviceId } from "../lib/devices";
import { canUseHomeTool, homeTools } from "../lib/home-tools";
import { useLang, useT } from "../lib/i18n";
import { currentPaletteAction, type PaletteAction } from "../lib/palette-actions";
import { isDesktop, selectedRelay, store, useStore } from "../lib/store";
import { localToolEnabled, useLocalToolEnabled } from "../modules/local-tools";
import { moduleEnabled, toolContext } from "./homeToolContext";
import { toolbarPreferencesAvailable } from "./ToolbarPreferences";
import { CommandPalette } from "./CommandPalette";

type State = ReturnType<typeof store.get>;
type Session = State["sessions"][number];

const sessionInstances = new WeakMap<Session, number>();
let nextSessionInstance = 1;

function sessionInstance(session: Session): number {
  const existing = sessionInstances.get(session);
  if (existing !== undefined) return existing;
  const instance = nextSessionInstance++;
  sessionInstances.set(session, instance);
  return instance;
}

function activeDesktops(sessions: State["sessions"]) {
  return sessions.filter(isDesktop).filter((s) => s.mode === "desktop" && s.state === "live");
}

function actionsFor(state: State, t: ReturnType<typeof useT>, lang: ReturnType<typeof useLang>, homeEnabled: boolean): PaletteAction[] {
  const context = toolContext(state, false);
  const tools = homeTools(context);
  if (!tools.length) return [];

  const settings = t("settings.title");
  const toolbar = import.meta.env.VITE_RETE_TOOLBAR === "1" && toolbarPreferencesAvailable(api.kind);
  const actions: PaletteAction[] = [
    { id: "settings:general", kind: "settings", section: "general", label: t("settings.general"),
      hint: toolbar ? `${settings} · ${lang === "ko" ? "도구 모음" : "Toolbar"}` : settings },
  ];
  if (tools.includes("host")) {
    actions.push({ id: "settings:host", kind: "settings", section: "host", label: t("settings.host"), hint: settings });
  }
  actions.push({ id: "settings:server", kind: "settings", section: "server", label: t("settings.server"), hint: settings });
  if (tools.includes("updates")) {
    actions.push({ id: "settings:updates", kind: "settings", section: "updates", label: t("settings.updates"), hint: settings });
  }
  actions.push({ id: "settings:about", kind: "settings", section: "about", label: t("settings.about"), hint: settings });

  const relay = selectedRelay(state);
  if (import.meta.env.VITE_RETE_PALETTE === "1" && import.meta.env.VITE_RETE_HOME === "1" && homeEnabled) {
    if (relay?.server && canUseHomeTool(context, "search")) {
      actions.push({ id: "home:search", kind: "home", tool: "search", server: relay.server,
        label: lang === "ko" ? "기기 검색" : "Find devices", hint: "" });
    }
    if (canUseHomeTool(context, "grid")) {
      actions.push({ id: "home:grid", kind: "home", tool: "grid", server: relay?.server ?? "",
        label: t("tabs.grid"), hint: "" });
    }
  }
  if (!moduleEnabled("core.controller")) return actions;
  for (const device of state.devices) {
    if (!relay?.server || device.server !== relay.server) continue;
    actions.push({
      id: `device:${JSON.stringify([device.server, device.code])}`,
      kind: "device", server: device.server, code: device.code,
      label: deviceTitle(device), hint: fmtCode(device.code),
      searchName: device.name,
    });
  }
  const sessionIdCounts = new Map<string, number>();
  const relaysByCode = new Map<string, Set<string>>();
  const openRelays = new Set<string>();
  for (const { id, code, server } of state.sessions) {
    sessionIdCounts.set(id, (sessionIdCounts.get(id) ?? 0) + 1);
    const relays = relaysByCode.get(code) ?? new Set<string>();
    relays.add(server);
    relaysByCode.set(code, relays);
    openRelays.add(server);
  }
  const relayOrdinals = new Map([...openRelays].sort().map((server, index) => [server, index + 1] as const));
  for (const session of activeDesktops(state.sessions)) {
    if (sessionIdCounts.get(session.id) !== 1) continue;
    const alias = state.devices.find((d) => d.server === session.server && d.code === session.code)?.alias;
    const code = fmtCode(session.code);
    const showRelay = session.server !== state.selectedServer || (relaysByCode.get(session.code)?.size ?? 0) > 1;
    const relayHint = showRelay ? ` · ${lang === "ko" ? "중계" : "Relay"} #${relayOrdinals.get(session.server)}` : "";
    actions.push({
      id: `session:${session.id}`, kind: "session", sessionId: session.id,
      server: session.server, code: session.code, instance: sessionInstance(session),
      label: alias || session.hostName || code, hint: `${t("devices.open")} · ${code}${relayHint}`,
    });
  }
  return actions;
}

export function HomePalette({ onDevice, onSearch }: {
  onDevice: (device: DeviceId) => void;
  onSearch: () => void;
}) {
  const t = useT();
  const lang = useLang();
  const paletteEnabled = useLocalToolEnabled("ui.palette");
  const homeEnabled = useLocalToolEnabled("ui.home");
  const state = useStore((s) => s);
  const { sessions } = state;
  const subscribe = useCallback((notify: () => void) => {
    const cleanup = sessions.map((s) => s.subscribe(notify));
    return () => { for (const unsubscribe of cleanup) unsubscribe(); };
  }, [sessions]);
  const snapshot = useCallback(() => JSON.stringify(sessions.map((s) => [
    s.id, s.server, s.code, sessionInstance(s),
    isDesktop(s) ? [s.mode, s.state, s.hostName] : null,
  ])), [sessions]);
  useSyncExternalStore(subscribe, snapshot, snapshot);

  const context = toolContext(state, false);
  if (!paletteEnabled || state.view !== "home" || !homeTools(context).length) return null;
  return (
    <CommandPalette actions={actionsFor(state, t, lang, homeEnabled)} lang={lang} blocked={context.blocked}
      relay={state.selectedServer}
      onChoose={(chosen) => {
        const current = store.get();
        if (!localToolEnabled("ui.palette") || current.view !== "home" || toolContext(current, false).blocked ||
          current.selectedServer !== state.selectedServer) return;
        const action = currentPaletteAction(actionsFor(current, t, lang, homeEnabled), chosen);
        if (!action) return;
        switch (action.kind) {
          case "settings": store.openSettings(action.section); break;
          case "device": onDevice(action); break;
          case "session": store.setView(action.sessionId); break;
          case "home":
            if (!localToolEnabled("ui.home")) return;
            if (action.tool === "search") onSearch();
            else store.setView("grid");
            break;
        }
      }} />
  );
}
