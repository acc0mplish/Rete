export function isShortcutTarget(
  target: { id: string; canCaptureKeyboard: boolean },
  state: { view: string; sessions: readonly { id: string }[] },
): boolean {
  const { view } = state;
  return view !== "home" && view !== "grid" && view !== "settings"
    && view === target.id
    && state.sessions.find((session) => session.id === view) === target
    && target.canCaptureKeyboard === true;
}
