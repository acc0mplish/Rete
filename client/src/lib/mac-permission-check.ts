import { parseMacPermissionResult, type MacPermissionResult } from "./macPermissionDelta.ts";

export async function checkMacPermissions(
  invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown>,
): Promise<MacPermissionResult | null> {
  try {
    const result = await invoke("host_state", { permissionCheck: true });
    return parseMacPermissionResult(result);
  } catch {
    return null;
  }
}
