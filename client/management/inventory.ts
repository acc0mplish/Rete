import type {
  ClientPage, DeviceRecord, Inventory, InventoryError, InventoryResult,
  LiveInventoryRequest, ManagementSession, ScopeRevision,
} from "../src/components/management/contracts.ts";

const API = "/api/management";
const UNAVAILABLE = { status: 503, code: "unavailable" } as const;
const FORBIDDEN = { status: 403, code: "forbidden" } as const;
const REQUEST_OPTIONS = {
  credentials: "same-origin",
  cache: "no-store",
  redirect: "error",
  mode: "same-origin",
} as const;

function responseError(status: number, code: unknown): InventoryError {
  switch (status) {
    case 400: return { status, code: code === "cursor-expired" ? code : "invalid-query" };
    case 401: return { status, code: "unauthenticated" };
    case 403: return code === "no-membership" ? { status, code } : FORBIDDEN;
    case 404: return { status, code: "not-found" };
    default: return UNAVAILABLE;
  }
}

async function get<T>(path: string, signal?: AbortSignal, revision?: ScopeRevision): Promise<InventoryResult<T>> {
  try {
    const headers = new Headers({ Accept: "application/json" });
    if (revision !== undefined) headers.set("X-Rete-Scope-Revision", revision);
    const response = await fetch(API + path, { ...REQUEST_OPTIONS, headers, signal });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      // The caller checks whether a known authorization failure still applies to its session.
      if (response.status !== 401 && response.status !== 403) signal?.throwIfAborted();
      return { ok: false, error: responseError(response.status, body?.code) };
    }
    const data = await response.json() as T;
    signal?.throwIfAborted();
    return { ok: true, data };
  } catch {
    signal?.throwIfAborted();
    return { ok: false, error: UNAVAILABLE };
  }
}

function checkRevision<T extends { readonly scopeRevision: ScopeRevision }>(
  result: InventoryResult<T>,
  expected: ScopeRevision,
): InventoryResult<T> {
  return result.ok && result.data?.scopeRevision !== expected
    ? { ok: false, error: FORBIDDEN }
    : result;
}

export const inventory: Inventory<LiveInventoryRequest> = {
  async assign(body, scopeRevision) {
    try {
      const response = await fetch(API + "/assignments", {
        ...REQUEST_OPTIONS, method: "POST", referrerPolicy: "strict-origin",
        headers: { "Content-Type": "application/json", "X-Rete-Scope-Revision": scopeRevision },
        body: JSON.stringify(body),
      });
      if (!response.ok) return { status: response.status };
      const data = await response.json();
      return Number.isInteger(data?.updated) && data.updated >= 0 && data.updated <= body.targets.length
        ? { updated: data.updated } : { status: 503 };
    } catch {
      return { status: 503 };
    }
  },
  getSession: ({ signal }) => get<ManagementSession>("/me", signal),
  async listClients(query, { signal, scopeRevision }) {
    const params = new URLSearchParams({
      q: query.q,
      sort: query.sort.by,
      direction: query.sort.direction,
      limit: String(query.limit),
    });
    for (const key of ["site", "group", "os", "status", "cursor", "versionState"] as const) {
      const value = query[key];
      if (value !== null && value !== undefined) params.set(key, value);
    }
    return checkRevision(await get<ClientPage>("/clients?" + params, signal, scopeRevision), scopeRevision);
  },
  async getDevice(id, { signal, scopeRevision }) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return { ok: false, error: { status: 404, code: "not-found" } };
    const result = checkRevision(await get<{ scopeRevision: ScopeRevision; device: DeviceRecord }>(
      "/clients/" + id, signal, scopeRevision,
    ), scopeRevision);
    return result.ok && result.data.device?.id !== id
      ? { ok: false, error: { status: 404, code: "not-found" } }
      : result;
  },
};

export async function postLogout(): Promise<boolean> {
  // Fetch supplies the protected Origin header for this same-origin POST.
  const response = await fetch("/auth/logout", {
    ...REQUEST_OPTIONS, method: "POST", referrerPolicy: "strict-origin",
  });
  return response.status === 204;
}
