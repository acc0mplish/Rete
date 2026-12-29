import type { MacPermissionResult } from "./macPermissionDelta";

export async function checkMacPermissions(
  invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown>,
): Promise<MacPermissionResult | null> {
  try {
    const result = await invoke("host_state", { permissionCheck: true });
    if (result === null || typeof result !== "object" || Object.getPrototypeOf(result) !== Object.prototype) {
      return null;
    }
    if (Reflect.ownKeys(result).length !== 2) return null;

    const screen = Object.getOwnPropertyDescriptor(result, "screen");
    const input = Object.getOwnPropertyDescriptor(result, "input");
    if (!screen?.enumerable || !input?.enumerable) return null;
    if (typeof screen.value !== "boolean" || typeof input.value !== "boolean") return null;

    return { screen: screen.value, input: input.value };
  } catch {
    return null;
  }
}
