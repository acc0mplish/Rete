import { cleanupComponents, type SupportTerminationRow } from "./supportTermination.ts";

export type SupportPreviewRow = SupportTerminationRow & { revision: string; canStop: boolean };
const identity = /^[A-Za-z0-9_-]{1,64}$/;
const revisionPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const site = /^[\p{L}\p{M}\p{N} _-]{1,64}$/u;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function row(value: unknown): value is SupportPreviewRow {
  if (!record(value) || typeof value.id !== "string" || !identity.test(value.id) ||
      typeof value.siteId !== "string" || !site.test(value.siteId) || !value.siteId.trim() ||
      typeof value.canStop !== "boolean" || typeof value.revision !== "string" || !revisionPattern.test(value.revision) ||
      (value.transport !== "direct" && value.transport !== "relay")) return false;
  if (value.state === "active") return Object.keys(value).length === 6;
  const { cleanup } = value;
  if (Object.keys(value).length !== 8 || value.canStop || !record(cleanup) || Object.keys(cleanup).length !== 3 ||
      !cleanupComponents.every(component => cleanup[component] === "pending" || cleanup[component] === "confirmed")) {
    return false;
  }
  const count = cleanupComponents.filter(component => cleanup[component] === "confirmed").length;
  if (value.state === "terminated") return value.reason === "confirmed" && count === 3;
  if (value.state === "unreached") {
    return value.reason === (count === 3 ? "awaiting-receipt" : "host-unavailable");
  }
  return value.state === "pending" && value.reason ===
    (count === 3 ? "awaiting-receipt" : count ? "cleanup-incomplete" : "awaiting-host");
}

export class SupportAccessError extends Error {}

export function createSupportApi(scopeRevision: string, sessionRevision: string) {
  async function post(path: "support-list" | "support-stop", body: object, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!scopeRevision.trim() || !/^[0-9a-f]{32}$/.test(sessionRevision)) throw new SupportAccessError();
    const response = await fetch("/api/management/" + path, {
      method: "POST", cache: "no-store", credentials: "same-origin", mode: "same-origin", redirect: "error",
      headers: { Accept: "application/json", "Content-Type": "application/json",
        "X-Rete-Scope-Revision": scopeRevision, "X-Rete-Session-Revision": sessionRevision },
      body: JSON.stringify(body), signal,
    });
    signal.throwIfAborted();
    if (!response.ok || response.headers.get("Content-Type")?.split(";")[0].trim() !== "application/json") {
      void response.body?.cancel().catch(() => {});
      if ([401, 403, 404, 409].includes(response.status)) throw new SupportAccessError();
      throw new Error("support-preview-unavailable");
    }
    const value: unknown = await response.json();
    signal.throwIfAborted();
    if (!record(value) || Object.keys(value).length !== 2 || value.scopeRevision !== scopeRevision ||
        !Array.isArray(value.items) || !value.items.every(row) ||
        new Set(value.items.map(item => item.id)).size !== value.items.length) {
      throw new Error("invalid-support-preview");
    }
    return value.items as SupportPreviewRow[];
  }

  return {
    list: (signal: AbortSignal) => post("support-list", {}, signal),
    async stop(target: SupportPreviewRow, signal: AbortSignal) {
      const { id, revision } = target;
      const items = await post("support-stop", { id, revision }, signal);
      if (!items.some(item => item.id === id && item.revision === revision && item.state !== "active")) {
        throw new Error("invalid-support-preview");
      }
      return items;
    },
  };
}
