export function isImeKey(
  event: Pick<KeyboardEvent, "isComposing" | "keyCode">,
  composing: boolean,
): boolean {
  return composing || event.isComposing || event.keyCode === 229;
}
