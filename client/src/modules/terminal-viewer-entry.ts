// Opt-in loader for the terminal graphics viewer module. The compile-time
// branch keeps the viewer, surface, encoder and viewport code out of any
// build that does not enable the module.
export type TerminalViewerEntry = typeof import("./entries/terminal-viewer.ts");

export async function loadTerminalViewer(): Promise<TerminalViewerEntry | null> {
  if (import.meta.env.VITE_RETE_TERMINAL_VIEWER === "1") {
    return import("./entries/terminal-viewer.ts");
  }
  return null;
}
