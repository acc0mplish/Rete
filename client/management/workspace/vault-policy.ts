import type { ManagementSession } from "../../src/components/management/contracts.ts";

export const VAULT_POLICY_ENDPOINT = "/synthetic/organization/vault-policy";
export const VAULT_POLICY_MANAGED_PATH = "/Library/Managed Preferences/kr.co.klic.rete.vault.json";
export const VAULT_POLICY_FILENAME = "kr.co.klic.rete.vault.json";

export type VaultPolicy = Readonly<{
  version: 1;
  revision: number;
  onePassword: boolean;
  bitwarden: boolean;
}>;

export type VaultPolicyAuditEntry = Readonly<{
  revision: number;
  at: number;
  actor: string;
  onePassword: boolean;
  bitwarden: boolean;
}>;

export type VaultPolicyState = Readonly<{
  policy: VaultPolicy;
  audit: readonly VaultPolicyAuditEntry[];
}>;

export type VaultPolicySaveCommand = Readonly<{
  action: "save";
  revision: number;
  onePassword: boolean;
  bitwarden: boolean;
}>;

export type VaultPolicyTransport = {
  read(signal: AbortSignal): Promise<unknown>;
  save(command: VaultPolicySaveCommand, signal: AbortSignal): Promise<unknown>;
};

export type VaultPolicyFailureStatus = "login" | "denied" | "conflict" | "expired" | "unavailable";

const json = "application/json";
const responseLimit = 256 * 1024;
const auditLimit = 500;
const maxDate = 8_640_000_000_000_000;
const policyKeys = ["version", "revision", "onePassword", "bitwarden"] as const;
const auditKeys = ["revision", "at", "actor", "onePassword", "bitwarden"] as const;
const stateKeys = ["policy", "audit"] as const;

function readRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (value === null || typeof value !== "object") return null;
  const prototype: unknown = Object.getPrototypeOf(value);
  if ((prototype !== Object.prototype && prototype !== null) || Reflect.ownKeys(value).length !== keys.length) {
    return null;
  }
  const record: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (!property?.enumerable || !Object.hasOwn(property, "value")) return null;
    record[key] = property.value;
  }
  return record;
}

function readArray(value: unknown, limit: number): unknown[] | null {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return null;
  const length = Object.getOwnPropertyDescriptor(value, "length");
  if (!length || length.enumerable || !Object.hasOwn(length, "value") || typeof length.value !== "number" ||
      !Number.isInteger(length.value) || length.value < 0 || length.value > limit ||
      Reflect.ownKeys(value).length !== length.value + 1) return null;
  const entries: unknown[] = [];
  for (let index = 0; index < length.value; index++) {
    const property = Object.getOwnPropertyDescriptor(value, index);
    if (!property?.enumerable || !Object.hasOwn(property, "value")) return null;
    entries.push(property.value);
  }
  return entries;
}

function validRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function validTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= maxDate;
}

function validActor(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value === value.trim() &&
    [...value].length <= 160 &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(value);
}

function readPolicy(value: unknown): VaultPolicy | null {
  const record = readRecord(value, policyKeys);
  if (!record) return null;
  const { version, revision, onePassword, bitwarden } = record;
  if (version !== 1 || !validRevision(revision) ||
      typeof onePassword !== "boolean" || typeof bitwarden !== "boolean") return null;
  return Object.freeze({ version: 1, revision, onePassword, bitwarden });
}

export function readVaultPolicyResponse(value: unknown): VaultPolicyState | null {
  try {
    const record = readRecord(value, stateKeys);
    if (!record) return null;
    const policy = readPolicy(record.policy);
    const entries = readArray(record.audit, auditLimit);
    if (!policy || !entries) return null;
    const audit: VaultPolicyAuditEntry[] = [];
    const revisions = new Set<number>();
    for (const entry of entries) {
      const item = readRecord(entry, auditKeys);
      if (!item) return null;
      const { revision, at: recordedAt, actor, onePassword, bitwarden } = item;
      if (!validRevision(revision) || revision > policy.revision || revisions.has(revision) ||
          !validTime(recordedAt) || !validActor(actor) ||
          typeof onePassword !== "boolean" || typeof bitwarden !== "boolean") return null;
      revisions.add(revision);
      audit.push(Object.freeze({ revision, at: recordedAt, actor, onePassword, bitwarden }));
    }
    return Object.freeze({ policy, audit: Object.freeze(audit) });
  } catch {
    return null;
  }
}

export function vaultPolicyDocument(policy: VaultPolicy): string {
  return JSON.stringify({ version: 1, revision: policy.revision,
    onePassword: policy.onePassword, bitwarden: policy.bitwarden });
}
export function sortVaultPolicyAudit(audit: readonly VaultPolicyAuditEntry[]): readonly VaultPolicyAuditEntry[] {
  return [...audit].sort((left, right) => right.revision - left.revision || right.at - left.at);
}

export function vaultPolicyFailureStatus(error: unknown): VaultPolicyFailureStatus {
  const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
  switch (status) {
    case 401: return "login";
    case 403: return "denied";
    case 409: return "conflict";
    case 410: return "expired";
    default: return "unavailable";
  }
}

export function confirmsVaultPolicySave(state: VaultPolicyState, command: VaultPolicySaveCommand): boolean {
  return state.policy.revision > command.revision &&
    state.policy.onePassword === command.onePassword &&
    state.policy.bitwarden === command.bitwarden;
}

export function canManageVaultPolicy(session: ManagementSession): boolean {
  return session?.permissions?.organization === true && session.principal?.role === "admin" &&
    typeof session.organization?.id === "string" && session.organization.id.length > 0 &&
    typeof session.principal?.id === "string" && session.principal.id.length > 0 &&
    typeof session.scopeRevision === "string" && session.scopeRevision.length > 0 &&
    session.scopeRevision.length <= 128 && !/[^A-Za-z0-9_-]/.test(session.scopeRevision);
}

export function sameVaultPolicySession(left: ManagementSession, right: ManagementSession): boolean {
  return left.organization.id === right.organization.id &&
    left.principal.id === right.principal.id &&
    left.principal.role === right.principal.role &&
    left.scopeRevision === right.scopeRevision &&
    left.syncedAt === right.syncedAt &&
    left.permissions.organization === right.permissions.organization;
}

export function vaultPolicySessionKey(session: ManagementSession): string {
  return JSON.stringify([
    session.organization.id, session.principal.id, session.principal.role,
    session.permissions.organization, session.scopeRevision, session.syncedAt,
  ]);
}

function fixtureOrigin(): string {
  if (typeof window === "undefined" || window.top !== window || !window.isSecureContext) throw { status: 0 };
  const origin = window.location.origin;
  const match = /^https:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(origin);
  if (!match || match[0] !== origin || Number(match[1]) > 65535 || window.origin !== origin) throw { status: 0 };
  return origin;
}

function identifier(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= limit &&
    !/[^A-Za-z0-9_-]/.test(value);
}

function saveBody(command: VaultPolicySaveCommand): string {
  if (!command || typeof command !== "object") throw { status: 400 };
  const prototype: unknown = Object.getPrototypeOf(command);
  if ((prototype !== Object.prototype && prototype !== null) ||
      Reflect.ownKeys(command).length !== 4) throw { status: 400 };
  function field(name: string): unknown {
    const property = Object.getOwnPropertyDescriptor(command, name);
    if (!property?.enumerable || !Object.hasOwn(property, "value")) throw { status: 400 };
    return property.value;
  }
  const action = field("action");
  const revision = field("revision");
  const onePassword = field("onePassword");
  const bitwarden = field("bitwarden");
  if (action !== "save" || !validRevision(revision) ||
      typeof onePassword !== "boolean" || typeof bitwarden !== "boolean") throw { status: 400 };
  return JSON.stringify({ action, revision, onePassword, bitwarden });
}

function discard(response: Response) {
  void response.body?.cancel().catch(() => {});
}
async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const length = response.headers.get("Content-Length");
  if (!response.body || response.bodyUsed ||
      response.headers.get("Content-Type") !== json ||
      (length !== null && (!/^[0-9]+$/.test(length) || Number(length) > responseLimit))) {
    discard(response);
    throw { status: 0 };
  }

  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let received = 0;
    let body = "";
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      received += chunk.value.byteLength;
      if (received > responseLimit) throw { status: 0 };
      body += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}
export function createVaultPolicyTransport(scopeRevision: string): VaultPolicyTransport {
  if (!identifier(scopeRevision, 128)) throw { status: 409 };
  const origin = fixtureOrigin();
  const url = origin + VAULT_POLICY_ENDPOINT;

  async function request(caller: AbortSignal, body: string): Promise<unknown> {
    if (fixtureOrigin() !== origin) throw { status: 0 };
    const signal = AbortSignal.any([caller, AbortSignal.timeout(5000)]);
    const headers = {
      Accept: json,
      "Content-Type": json,
      "X-Rete-Workspace-Action": "vault-policy",
      "X-Rete-Session-Revision": scopeRevision,
    };
    let response: Response;
    try {
      signal.throwIfAborted();
      response = await window.fetch(url, {
        method: "POST", credentials: "same-origin", mode: "cors",
        redirect: "error", cache: "no-store", signal, headers, body,
      });
    } catch {
      throw { status: 0 };
    }
    if (signal.aborted || response.redirected || response.url !== url) {
      discard(response);
      throw { status: 0 };
    }
    if (response.status !== 200) {
      discard(response);
      throw { status: response.status };
    }
    try {
      if (fixtureOrigin() !== origin) {
        discard(response);
        throw { status: 0 };
      }
      const value = await readJson(response, signal);
      if (fixtureOrigin() !== origin) throw { status: 0 };
      return value;
    } catch {
      throw { status: 0 };
    }
  }

  return {
    read: signal => request(signal, JSON.stringify({ action: "read" })),
    save: (command, signal) => request(signal, saveBody(command)),
  };
}
