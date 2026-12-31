import {
  normalizeVaultError,
  parseVaultRequest,
  parseVaultSnapshot,
  type VaultError,
  type VaultRequest,
  type VaultSnapshot,
} from "./vault-protocol.ts";

export type VaultInvoke = (
  command: "vault_settings",
  args: { request: VaultRequest },
) => Promise<unknown>;

export type VaultRuntime = {
  request: (request: VaultRequest) => Promise<VaultSnapshot>;
  getSnapshot: () => VaultSnapshot | null;
  subscribe: (listener: () => void) => () => void;
};

function immutable(snapshot: VaultSnapshot): VaultSnapshot {
  for (const binding of snapshot.bindings) Object.freeze(binding);
  Object.freeze(snapshot.providers);
  Object.freeze(snapshot.blocked);
  Object.freeze(snapshot.bindings);
  Object.freeze(snapshot);
  return snapshot;
}

/**
 * Shared settings bridge. Only the newest started request may publish; older
 * replies still settle for their caller but never replace the cached snapshot.
 * The cache stores just the closed snapshot, never requests, replies or errors.
 */
export function createVaultRuntime(invoke: VaultInvoke): VaultRuntime {
  let snapshot: VaultSnapshot | null = null;
  let availability: "unknown" | "available" | "unavailable" = "unknown";
  let latest = 0;
  let statusPending = false;
  const listeners = new Set<() => void>();

  function notify(): void {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // One consumer must not prevent the others from observing the snapshot.
      }
    }
  }

  function markUnavailable(ticket: number, action: VaultRequest["action"]): void {
    if (ticket !== latest || action !== "status") return;
    availability = "unavailable";
    if (snapshot !== null) {
      snapshot = null;
      notify();
    }
  }

  async function request(input: VaultRequest): Promise<VaultSnapshot> {
    const parsed = parseVaultRequest(input);
    if (!parsed) throw "invalid" satisfies VaultError;
    const ticket = ++latest;

    let reply: unknown;
    try {
      reply = await invoke("vault_settings", { request: parsed });
    } catch (error) {
      const code = normalizeVaultError(error);
      markUnavailable(ticket, parsed.action);
      throw code;
    }

    const candidate = parseVaultSnapshot(reply);
    if (!candidate) {
      markUnavailable(ticket, parsed.action);
      throw "failed" satisfies VaultError;
    }

    const next = immutable(candidate);
    if (ticket !== latest) return next;
    availability = "available";
    snapshot = next;
    notify();
    return next;
  }

  function ensureStatus(): void {
    if (availability !== "unknown" || statusPending) return;
    statusPending = true;
    void request({ action: "status" }).catch(() => {}).finally(() => {
      statusPending = false;
    });
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    ensureStatus();
    return () => {
      listeners.delete(listener);
    };
  }

  return {
    request,
    getSnapshot: () => snapshot,
    subscribe,
  };
}
