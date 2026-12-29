const navigationActions = new Map([
  [33, "pageUp"],
  [34, "pageDown"],
  [35, "end"],
  [36, "home"],
  [37, "left"],
  [38, "up"],
  [39, "right"],
  [40, "down"],
] as const);

export type NavigationAction = NonNullable<ReturnType<typeof navigationActions.get>>;

type NavigationEvent = Pick<KeyboardEvent,
  "isTrusted" | "defaultPrevented" | "isComposing" | "location" |
  "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "getModifierState" | "keyCode"
>;

export function localNavigationAction(event: NavigationEvent): NavigationAction | undefined {
  if (!event.isTrusted || event.defaultPrevented || event.isComposing || event.location !== 0
    || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
    || event.getModifierState("AltGraph")) return undefined;

  // Use the legacy numeric navigation IDs so this path never reads character-bearing fields.
  const code = event.keyCode;
  for (const [navigationCode, action] of navigationActions) {
    if (code === navigationCode) return action;
  }
}
