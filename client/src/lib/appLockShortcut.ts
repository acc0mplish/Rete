export function isAppLockShortcut(event: KeyboardEvent): boolean {
  return event.code === 'KeyL' && event.ctrlKey && event.shiftKey &&
    !event.altKey && !event.metaKey && !event.getModifierState('AltGraph');
}
