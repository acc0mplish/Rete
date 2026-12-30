import { macScreenStatus, parseMacPermissionResult, type MacPermissionResult } from "./macPermissionDelta.ts";

export function macPermissionReadiness(result: MacPermissionResult | null, viewOnly: boolean) {
  const permissions = parseMacPermissionResult(result);
  return {
    viewing: macScreenStatus(permissions),
    input: viewOnly ? "restricted" : permissions?.input === true ? "passed" : "unknown",
  } as const;
}
