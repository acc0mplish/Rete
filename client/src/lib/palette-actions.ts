export type PaletteAction = { id: string; label: string; hint: string } & (
  | { kind: "settings"; section: "general" | "server" | "about" | "host" | "updates" }
  | { kind: "device"; server: string; code: string }
  | { kind: "session"; sessionId: string }
  | { kind: "home"; tool: "search" | "grid"; server: string }
);

function normalizeSearch(text: string): string {
  return text.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
}

export function filterPaletteActions(actions: readonly PaletteAction[], query: string): PaletteAction[] {
  const search = normalizeSearch(query);
  const compactSearch = search.replace(/ /g, "");
  return actions.filter((action) =>
    normalizeSearch(action.label).includes(search) ||
    normalizeSearch(action.hint).includes(search) ||
    (action.kind === "device" &&
      normalizeSearch(action.code).replace(/ /g, "").includes(compactSearch)),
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
      return current?.kind === "session" && current.sessionId === chosen.sessionId ? current : null;
    case "home":
      return current?.kind === "home" && current.tool === chosen.tool &&
        current.server === chosen.server ? current : null;
  }
}
