// #115 credential-vault UI protocol: only closed values cross the IPC boundary.

export const VAULT_PROVIDERS = ["onePassword", "bitwarden"] as const;
export type VaultProvider = (typeof VAULT_PROVIDERS)[number];
export type VaultSelection = "off" | VaultProvider;

export type VaultBinding = {
  server: string;
  code: string;
  provider: VaultProvider;
};

export type VaultSnapshot = {
  selected: VaultSelection;
  providers: VaultProvider[];
  blocked: VaultProvider[];
  bindings: VaultBinding[];
};

export type VaultRequest =
  | { action: "status" }
  | { action: "select"; provider: VaultSelection }
  | { action: "bind"; server: string; code: string; provider: VaultProvider; vaultId?: string; itemId: string }
  | { action: "remove"; server: string; code: string }
  | { action: "test"; server: string; code: string }
  | { action: "cancel" };

export const VAULT_ERRORS = [
  "cancelled",
  "unavailable",
  "denied",
  "invalid",
  "blocked",
  "missing",
  "busy",
  "not_installed",
  "failed",
] as const;
export type VaultError = (typeof VAULT_ERRORS)[number];

const providerSet: ReadonlySet<string> = new Set(VAULT_PROVIDERS);
const selectionSet: ReadonlySet<string> = new Set(["off", ...VAULT_PROVIDERS]);
const errorSet: ReadonlySet<string> = new Set(VAULT_ERRORS);

function isPlainObject(value: unknown): value is object {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Copy only enumerable data properties of an exact-key plain object. */
function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!isPlainObject(value)) return null;
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length !== keys.length) return null;
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    if (!ownKeys.includes(key)) return null;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return null;
    result[key] = descriptor.value;
  }
  return result;
}

/** Dense data-only array without extra own properties. */
function exactArray(value: unknown): unknown[] | null {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return null;
  const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) return null;
  if (Reflect.ownKeys(value).length !== length + 1) return null;
  const items: unknown[] = [];
  for (let index = 0; index < length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return null;
    items.push(descriptor.value);
  }
  return items;
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isProvider(value: unknown): value is VaultProvider {
  return typeof value === "string" && providerSet.has(value);
}

function isSelection(value: unknown): value is VaultSelection {
  return typeof value === "string" && selectionSet.has(value);
}

function requestAction(value: unknown): string | null {
  if (!isPlainObject(value)) return null;
  const descriptor = Object.getOwnPropertyDescriptor(value, "action");
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return null;
  return typeof descriptor.value === "string" ? descriptor.value : null;
}

function readProviders(value: unknown): VaultProvider[] | null {
  const items = exactArray(value);
  if (!items) return null;
  const seen = new Set<VaultProvider>();
  const providers: VaultProvider[] = [];
  for (const item of items) {
    if (!isProvider(item) || seen.has(item)) return null;
    seen.add(item);
    providers.push(item);
  }
  return providers;
}

function readBindings(value: unknown): VaultBinding[] | null {
  const items = exactArray(value);
  if (!items) return null;
  const seen = new Set<string>();
  const bindings: VaultBinding[] = [];
  for (const item of items) {
    const row = exactRecord(item, ["server", "code", "provider"]);
    if (!row || !isText(row.server) || !isText(row.code) || !isProvider(row.provider)) return null;
    const key = JSON.stringify([row.server, row.code]);
    if (seen.has(key)) return null;
    seen.add(key);
    bindings.push({ server: row.server, code: row.code, provider: row.provider });
  }
  return bindings;
}

/** Validate an outgoing request and return a clean copy without extra properties. */
export function parseVaultRequest(value: unknown): VaultRequest | null {
  try {
    const action = requestAction(value);
    if (action === "status" || action === "cancel") {
      const row = exactRecord(value, ["action"]);
      return row ? { action } : null;
    }
    if (action === "select") {
      const row = exactRecord(value, ["action", "provider"]);
      return row && isSelection(row.provider) ? { action, provider: row.provider } : null;
    }
    if (action === "remove" || action === "test") {
      const row = exactRecord(value, ["action", "server", "code"]);
      return row && isText(row.server) && isText(row.code)
        ? { action, server: row.server, code: row.code }
        : null;
    }
    if (action === "bind") {
      const required = exactRecord(value, ["action", "server", "code", "provider", "itemId"]);
      const optional = required ? null : exactRecord(value, ["action", "server", "code", "provider", "vaultId", "itemId"]);
      const row = required ?? optional;
      if (!row || !isText(row.server) || !isText(row.code) || !isProvider(row.provider) || !isText(row.itemId)) {
        return null;
      }
      if (optional) {
        if (!isText(optional.vaultId)) return null;
        return {
          action,
          server: row.server,
          code: row.code,
          provider: row.provider,
          vaultId: optional.vaultId,
          itemId: row.itemId,
        };
      }
      return { action, server: row.server, code: row.code, provider: row.provider, itemId: row.itemId };
    }
    return null;
  } catch {
    return null;
  }
}

/** Validate a native reply against the exact closed safe snapshot; extras (IDs) are rejected. */
export function parseVaultSnapshot(value: unknown): VaultSnapshot | null {
  try {
    const row = exactRecord(value, ["selected", "providers", "blocked", "bindings"]);
    if (!row || !isSelection(row.selected)) return null;
    const providers = readProviders(row.providers);
    const blocked = readProviders(row.blocked);
    const bindings = readBindings(row.bindings);
    if (!providers || !blocked || !bindings) return null;
    return { selected: row.selected, providers, blocked, bindings };
  } catch {
    return null;
  }
}

/** Map any thrown value, including raw native errors, to one closed code. */
export function normalizeVaultError(error: unknown): VaultError {
  try {
    if (typeof error === "string") return errorSet.has(error) ? (error as VaultError) : "failed";
    if (error instanceof Error) {
      const message: unknown = error.message;
      return typeof message === "string" && errorSet.has(message) ? (message as VaultError) : "failed";
    }
    return "failed";
  } catch {
    return "failed";
  }
}

const MESSAGES: Record<VaultError, { en: string; ko: string }> = {
  cancelled: { en: "The vault operation was cancelled.", ko: "금고 작업이 취소되었습니다." },
  unavailable: { en: "Vault integration is unavailable.", ko: "금고 연동을 사용할 수 없습니다." },
  denied: { en: "Access to the password manager was denied.", ko: "비밀번호 관리자 접근이 거부되었습니다." },
  invalid: { en: "The vault request is invalid.", ko: "금고 요청이 올바르지 않습니다." },
  blocked: { en: "Vault access is blocked.", ko: "금고 접근이 차단되었습니다." },
  missing: { en: "The selected vault item was not found.", ko: "선택한 금고 항목을 찾을 수 없습니다." },
  busy: { en: "The vault is busy. Try again.", ko: "금고가 사용 중입니다. 다시 시도하세요." },
  not_installed: { en: "The password manager CLI is not installed.", ko: "비밀번호 관리자 CLI가 설치되어 있지 않습니다." },
  failed: { en: "The vault operation failed.", ko: "금고 작업에 실패했습니다." },
};

/** Fixed user-facing copy; raw error text, paths and credentials never pass through. */
export function vaultMessage(error: unknown, lang: string): string {
  const code = normalizeVaultError(error);
  const korean = typeof lang === "string" && lang.trim().toLowerCase().split(/[-_]/)[0] === "ko";
  return MESSAGES[code][korean ? "ko" : "en"];
}
