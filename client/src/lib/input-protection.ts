import type { PrivacyState } from "./api";

export const INPUT_PROTECTION_REQUIRED_DETAIL = "input-protection-required";

export function reportsInputProtectionRequired(state: PrivacyState, detail: string | null): boolean {
  return state !== "on" && detail === INPUT_PROTECTION_REQUIRED_DETAIL;
}
