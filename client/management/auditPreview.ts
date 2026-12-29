import type { InventoryResult, ScopeRevision } from "../src/components/management/contracts.ts";

const DAY = 86_400_000;
export const AUDIT_PREVIEW_LIFETIME = 300_000;
const ROW_FIELDS = ["source", "sequence", "receivedAt", "timestamp", "event", "module", "reason"];

// Wire module IDs accepted by registry/device-audit-record.mjs.
const MODULES = new Set([
  "core.proto", "core.link", "core.host", "core.controller", "core.identity",
  "core.input", "core.capture-encode", "core.ui-shell", "usb.dock", "codec.riv",
  "media.opus", "display.topology", "clipboard.backend", "session.diagnostics",
  "media.metal-decode", "media.audio", "media.mic", "media.camera", "input.gamepad",
  "display.virtual", "display.privacy", "display.extension", "app.remote",
  "session.annotation", "clipboard.text-image", "clipboard.files", "terminal",
  "session.view-only", "session.device-action", "session.host-mute", "session.direct",
  "console.web", "console.tv", "devices.address-book", "system.update", "system.tray",
  "system.autostart", "system.wallpaper", "system.popout", "system.awdl", "system.power",
  "host.winsvc", "system.maintenance", "platform.capture-backends", "server.relay",
  "server.codes", "server.limits", "server.web-console", "account.fleet", "policy.org",
  "audit.collect", "files.manager", "automation.cli", "automation.mcp", "net.port-forward",
  "session.recording", "ops.wall", "ops.power", "relay.managed", "agent.headless", "ui.branding",
]);

export type AuditQuery = Readonly<{ id: string; generation: number; from: number; until: number }>;
type AuditRow = Readonly<{
  source: "device";
  sequence: number;
  receivedAt: number;
  timestamp: number;
  event: number;
  module: string;
  reason: number;
}>;
export type AuditPreview = Readonly<{ previewId: string; rows: readonly AuditRow[] }>;

type Request = { scopeRevision: ScopeRevision; signal: AbortSignal };
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;
const INVALID_QUERY = { ok: false, error: { status: 400, code: "invalid-query" } } as const;

export function lastDayAuditQuery(id: string, generation: number, until = Date.now()): AuditQuery {
  return { id, generation, from: until - DAY, until };
}

function uint(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validQuery({ id, generation, from, until }: AuditQuery): boolean {
  return typeof id === "string" && id.length > 0 && id.length <= 64 && !/[^A-Za-z0-9_-]/.test(id) &&
    uint(generation) && generation > 0 && uint(from) && uint(until) &&
    until <= 253_402_300_799_999 && until > from && until - from <= 30 * DAY;
}

function exactRecord(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === fields.length && fields.every(field => {
      const descriptor = Object.getOwnPropertyDescriptor(value, field);
      return descriptor?.enumerable === true && Object.hasOwn(descriptor, "value");
    });
}

function validPreviewId(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

function checkedRows(value: unknown, query: AuditQuery): readonly AuditRow[] | null {
  if (!Array.isArray(value) || value.length > 100 || Reflect.ownKeys(value).length !== value.length + 1) return null;
  const rows: AuditRow[] = [];
  let previousSequence = 0;
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    const row: unknown = descriptor?.value;
    if (!descriptor?.enumerable || !exactRecord(row, ROW_FIELDS)) return null;
    const { source, sequence, receivedAt, timestamp, event, module, reason } = row;
    if (source !== "device" || !uint(sequence) || sequence <= previousSequence ||
        !uint(receivedAt) || receivedAt < query.from || receivedAt >= query.until ||
        !uint(timestamp) || !uint(event) || event > 9 || typeof module !== "string" ||
        !(MODULES.has(module) || module === "" && ((event >= 3 && event <= 6) || event === 9)) ||
        !(reason === 255 || uint(reason) && reason >= 1 && reason <= 14) ||
        event === 7 && (module !== "ui.branding" || (reason !== 6 && reason !== 7))) return null;
    rows.push(Object.freeze({ source, sequence, receivedAt, timestamp, event, module, reason }));
    previousSequence = sequence;
  }
  return Object.freeze(rows);
}

export function parseAuditPreview(value: unknown, query: AuditQuery): AuditPreview | null {
  if (!validQuery(query) || !exactRecord(value, ["previewId", "rows"]) || !validPreviewId(value.previewId)) return null;
  const rows = checkedRows(value.rows, query);
  return rows && Object.freeze({ previewId: value.previewId, rows });
}

export function matchedAuditExport(value: unknown, preview: AuditPreview, query: AuditQuery): string | null {
  if (!validQuery(query) || !exactRecord(value, ["version", "rows"]) || value.version !== 1) return null;
  const rows = checkedRows(value.rows, query);
  if (!rows || JSON.stringify(rows) !== JSON.stringify(preview.rows)) return null;
  return JSON.stringify({ version: 1, rows: preview.rows });
}

async function post<T>(
  path: "audit-preview" | "audit-export", body: object, { scopeRevision, signal }: Request,
  parse: (value: unknown) => T | null,
): Promise<InventoryResult<T>> {
  if (!scopeRevision.trim() || signal.aborted) return UNAVAILABLE;
  try {
    const response = await fetch("/api/management/" + path, {
      method: "POST", credentials: "same-origin", mode: "same-origin", redirect: "error", cache: "no-store", signal,
      headers: { Accept: "application/json", "Content-Type": "application/json", "X-Rete-Scope-Revision": scopeRevision },
      body: JSON.stringify(body),
    });
    signal.throwIfAborted();
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      switch (response.status) {
        case 400: return INVALID_QUERY;
        case 401: return { ok: false, error: { status: 401, code: "unauthenticated" } };
        case 403: return { ok: false, error: { status: 403, code: "forbidden" } };
        case 404: return { ok: false, error: { status: 404, code: "not-found" } };
        default: return UNAVAILABLE;
      }
    }
    if (response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      void response.body?.cancel().catch(() => {});
      return UNAVAILABLE;
    }
    const data = parse(await response.json());
    signal.throwIfAborted();
    return data === null ? UNAVAILABLE : { ok: true, data };
  } catch {
    return UNAVAILABLE;
  }
}

export function loadAuditPreview(query: AuditQuery, request: Request): Promise<InventoryResult<AuditPreview>> {
  if (!validQuery(query)) return Promise.resolve(INVALID_QUERY);
  const { id, generation, from, until } = query;
  const body = { id, generation, from, until };
  return post("audit-preview", body, request, value => parseAuditPreview(value, body));
}

export function exportAuditPreview(
  preview: AuditPreview, query: AuditQuery, request: Request,
): Promise<InventoryResult<string>> {
  if (!validPreviewId(preview.previewId) || !validQuery(query)) return Promise.resolve(INVALID_QUERY);
  return post("audit-export", { previewId: preview.previewId }, request, value => matchedAuditExport(value, preview, query));
}
