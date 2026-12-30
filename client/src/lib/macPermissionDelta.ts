export type MacPermissionResult = { screen: boolean; input: boolean; screenDenied?: true };

type PermissionDelta = "passed" | "unknown" | "same";

function isEnumerableDataProperty(
  descriptor: PropertyDescriptor | undefined,
): descriptor is { value: unknown } {
  return descriptor?.enumerable === true && Object.hasOwn(descriptor, "value");
}

export function parseMacPermissionResult(value: unknown): MacPermissionResult | null {
  try {
    if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) {
      return null;
    }

    const keyCount = Reflect.ownKeys(value).length;
    if (keyCount !== 2 && keyCount !== 3) return null;

    const screen = Object.getOwnPropertyDescriptor(value, "screen");
    const input = Object.getOwnPropertyDescriptor(value, "input");
    if (!isEnumerableDataProperty(screen) || !isEnumerableDataProperty(input)) return null;
    if (typeof screen.value !== "boolean" || typeof input.value !== "boolean") return null;

    const denial = Object.getOwnPropertyDescriptor(value, "screenDenied");
    if (keyCount === 2 && denial === undefined) return { screen: screen.value, input: input.value };
    if (keyCount !== 3 || screen.value || !isEnumerableDataProperty(denial) || denial.value !== true) {
      return null;
    }
    return { screen: false, input: input.value, screenDenied: true };
  } catch {
    return null;
  }
}

export function macScreenStatus(result: MacPermissionResult | null): "passed" | "denied" | "unknown" {
  if (result?.screen === true) return "passed";
  return result?.screen === false && Object.hasOwn(result, "screenDenied") && result.screenDenied === true
    ? "denied"
    : "unknown";
}

function comparePermission(previous: boolean, current: boolean): PermissionDelta {
  if (previous === current) return "same";
  return current ? "passed" : "unknown";
}

export function macPermissionDelta(
  previous: MacPermissionResult | null,
  current: MacPermissionResult,
): { screen: PermissionDelta | "denied"; input: PermissionDelta } | null {
  const before = parseMacPermissionResult(previous);
  const after = parseMacPermissionResult(current);
  if (!before || !after) return null;

  const previousScreen = macScreenStatus(before);
  const currentScreen = macScreenStatus(after);
  return {
    screen: previousScreen === currentScreen ? "same" : currentScreen,
    input: comparePermission(before.input, after.input),
  };
}
