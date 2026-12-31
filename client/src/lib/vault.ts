import { invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";
import { createVaultRuntime } from "./vault-runtime.ts";
import type { VaultRequest, VaultSnapshot } from "./vault-protocol.ts";

export type { VaultProvider, VaultSnapshot, VaultRequest } from "./vault-protocol.ts";
export { vaultMessage } from "./vault-protocol.ts";

const runtime = createVaultRuntime((command, args) => invoke(command, args));
const noSnapshot = () => null;

/** Invoke the strict vault settings command; rejections are closed error codes. */
export function vaultRequest(request: VaultRequest): Promise<VaultSnapshot> {
  return runtime.request(request);
}

/** Shared vault snapshot; null in browsers, unsupported builds or failed detection. */
export function useVault(): VaultSnapshot | null {
  return useSyncExternalStore(runtime.subscribe, runtime.getSnapshot, noSnapshot);
}
