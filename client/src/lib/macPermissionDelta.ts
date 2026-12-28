export type MacPermissionResult = { screen: boolean; input: boolean };

type PermissionDelta = "passed" | "unknown" | "same";

function isPermissionResult(value: MacPermissionResult | null): value is MacPermissionResult {
  return typeof value === "object" && value !== null
    && typeof value.screen === "boolean" && typeof value.input === "boolean";
}

function comparePermission(previous: boolean, current: boolean): PermissionDelta {
  if (previous === current) return "same";
  return current ? "passed" : "unknown";
}

export function macPermissionDelta(
  previous: MacPermissionResult | null,
  current: MacPermissionResult,
): Record<"screen" | "input", PermissionDelta> | null {
  if (!isPermissionResult(previous) || !isPermissionResult(current)) return null;

  return {
    screen: comparePermission(previous.screen, current.screen),
    input: comparePermission(previous.input, current.input),
  };
}
