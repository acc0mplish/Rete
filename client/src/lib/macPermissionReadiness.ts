import type { MacPermissionResult } from "./macPermissionDelta";

export function macPermissionReadiness(result: MacPermissionResult | null, viewOnly: boolean) {
  // A failed preflight cannot distinguish a denial from a pending restart.
  return {
    viewing: result?.screen === true ? "passed" : "unknown",
    input: viewOnly ? "restricted" : result?.input === true ? "passed" : "unknown",
  } as const;
}
