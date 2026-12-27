import { useCallback, useSyncExternalStore } from "react";
import { api } from "../lib/api";
import { deviceTitle, fmtCode, type DeviceId } from "../lib/devices";
import { useLang, useT } from "../lib/i18n";
import { currentPaletteAction, type PaletteAction } from "../lib/palette-actions";
import { isDesktop, selectedRelay, store, useStore } from "../lib/store";
import { moduleUiRegistration } from "../modules/ui-registry";
import { CommandPalette } from "./CommandPalette";

type State = ReturnType<typeof store.get>;

function available() {
  const module = api.kind === "web" ? "console.web" : "core.ui-shell";
  return moduleUiRegistration(module)?.manifest.defaultEnabled === true;
}

function blocked(state: State) {
  return state.view !== "home" || !!state.confirm || state.draft.busy || state.savingServers;
}

function activeDesktops(sessions: State["sessions"]) {
  return sessions.filter(isDesktop).filter((s) => s.mode === "desktop" && s.state === "live");
}

function actionsFor(state: State, t: ReturnType<typeof useT>): PaletteAction[] {
  const settings = t("settings.title");
  const actions: PaletteAction[] = [
    { id: "settings:general", kind: "settings", section: "general", label: t("settings.general"), hint: settings },
  ];
  if (api.host && state.host?.available) {
    actions.push({ id: "settings:host", kind: "settings", section: "host", label: t("settings.host"), hint: settings });
  }
  actions.push({ id: "settings:server", kind: "settings", section: "server", label: t("settings.server"), hint: settings });
  if (api.updates && state.update?.enabled) {
    actions.push({ id: "settings:updates", kind: "settings", section: "updates", label: t("settings.updates"), hint: settings });
  }
  actions.push({ id: "settings:about", kind: "settings", section: "about", label: t("settings.about"), hint: settings });

  const relay = selectedRelay(state);
  for (const device of state.devices) {
    if (!relay?.server || device.server !== relay.server) continue;
    actions.push({
      id: `device:${JSON.stringify([device.server, device.code])}`,
      kind: "device", server: device.server, code: device.code,
      label: deviceTitle(device), hint: fmtCode(device.code),
    });
  }
  for (const session of activeDesktops(state.sessions)) {
    const alias = state.devices.find((d) => d.server === session.server && d.code === session.code)?.alias;
    const code = fmtCode(session.code);
    actions.push({
      id: `session:${session.id}`, kind: "session", sessionId: session.id,
      label: alias || session.hostName || code, hint: `${t("devices.open")} · ${code}`,
    });
  }
  return actions;
}

export function HomePalette({ onDevice }: { onDevice: (device: DeviceId) => void }) {
  const t = useT();
  const lang = useLang();
  const state = useStore((s) => s);
  const { sessions } = state;
  const subscribe = useCallback((notify: () => void) => {
    const cleanup = sessions.filter(isDesktop).map((s) => s.subscribe(notify));
    return () => { for (const unsubscribe of cleanup) unsubscribe(); };
  }, [sessions]);
  const snapshot = useCallback(() => JSON.stringify(activeDesktops(sessions)
    .map((s) => [s.id, s.hostName])), [sessions]);
  useSyncExternalStore(subscribe, snapshot, snapshot);

  if (!available() || state.view !== "home") return null;
  return (
    <CommandPalette actions={actionsFor(state, t)} lang={lang} blocked={blocked(state)}
      onChoose={(chosen) => {
        const current = store.get();
        if (blocked(current) || !available() || current.selectedServer !== state.selectedServer) return;
        const action = currentPaletteAction(actionsFor(current, t), chosen);
        if (!action) return;
        switch (action.kind) {
          case "settings": store.openSettings(action.section); break;
          case "device": onDevice(action); break;
          case "session": store.setView(action.sessionId); break;
        }
      }} />
  );
}
