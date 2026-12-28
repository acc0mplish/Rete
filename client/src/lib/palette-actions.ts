import { matchesDeviceSearch, normalizeDeviceSearch } from "./device-search.ts";

export type PaletteAction = { id: string; label: string; hint: string } & (
  | { kind: "settings"; section: "general" | "server" | "about" | "host" | "updates" }
  | { kind: "device"; server: string; code: string; searchName?: string }
  | { kind: "session"; sessionId: string; server: string; code: string; instance: number }
  | { kind: "home"; tool: "search" | "grid"; server: string }
);

export function filterPaletteActions(actions: readonly PaletteAction[], query: string): PaletteAction[] {
  const search = normalizeDeviceSearch(query);
  return actions.filter((action) =>
    normalizeDeviceSearch(action.hint).includes(search) ||
    (action.kind === "device" || action.kind === "session"
      ? matchesDeviceSearch(action.label, action.kind === "device" ? action.searchName ?? "" : "", action.code, query)
      : normalizeDeviceSearch(action.label).includes(search)),
  );
}

export function paletteShortcut(event: Pick<
  KeyboardEvent,
  "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "repeat" | "isComposing" | "defaultPrevented" | "keyCode"
>): boolean {
  return event.key.toLowerCase() === "k" &&
    event.ctrlKey !== event.metaKey &&
    !event.altKey && !event.shiftKey && !event.repeat &&
    !event.isComposing && !event.defaultPrevented && event.keyCode !== 229;
}

export function currentPaletteAction(actions: readonly PaletteAction[], chosen: PaletteAction): PaletteAction | null {
  let current: PaletteAction | null = null;
  for (const action of actions) {
    if (action.id !== chosen.id) continue;
    if (current) return null;
    current = action;
  }

  switch (chosen.kind) {
    case "settings":
      return current?.kind === "settings" && current.section === chosen.section ? current : null;
    case "device":
      return current?.kind === "device" && current.server === chosen.server &&
        current.code === chosen.code ? current : null;
    case "session":
      return current?.kind === "session" &&
        typeof chosen.sessionId === "string" && current.sessionId === chosen.sessionId &&
        typeof chosen.server === "string" && current.server === chosen.server &&
        typeof chosen.code === "string" && current.code === chosen.code &&
        Number.isSafeInteger(chosen.instance) && chosen.instance > 0 &&
        current.instance === chosen.instance ? current : null;
    case "home":
      return current?.kind === "home" && current.tool === chosen.tool &&
        current.server === chosen.server ? current : null;
  }
}
