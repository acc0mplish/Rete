export const TEXT_SEND_LIMIT = 16_384;

export function textSendPolicy(flag: unknown, policy: unknown, managed: boolean): boolean {
  return flag === "1" && policy === "allow" && !managed;
}

export function textSendBuildAllowed(managed: boolean): boolean {
  return typeof import.meta.env !== "undefined"
    && textSendPolicy(import.meta.env.VITE_RETE_TEXT_SEND, import.meta.env.VITE_RETE_TEXT_SEND_POLICY, managed);
}

export interface TextSendAccess {
  allowed: boolean;
  connection: number | null;
  active: boolean;
  interactive: boolean;
  unlocked: boolean;
  focused: boolean;
}

export function textSendConnection(access: TextSendAccess): number | null {
  return access.allowed && access.active && access.interactive && access.unlocked && access.focused
    ? access.connection
    : null;
}

export function typedTextState(text: string): "empty" | "tooLong" | "malformed" | "valid" {
  if (!text.length) return "empty";
  if (text.length > TEXT_SEND_LIMIT) return "tooLong";
  // Unicode mode matches lone surrogate code points but skips intact pairs.
  return /[\uD800-\uDFFF]/u.test(text) ? "malformed" : "valid";
}

export function validTypedText(text: string): boolean {
  return typedTextState(text) === "valid";
}
