export const PRIVATE_ENTRY_PATH = "/api/management/private-entry";
export const QR_QUIET_ZONE = 4;

export type PrivateEntry = Readonly<{
  origin: string;
  rows: readonly string[];
}>;

export type PrivateEntryFailure =
  | "unavailable"
  | "auth"
  | "forbidden"
  | "invalid"
  | "server"
  | "network";

export type PrivateEntryResult =
  | { readonly ok: true; readonly entry: PrivateEntry }
  | { readonly ok: false; readonly reason: PrivateEntryFailure };

function validAuthority(authority: string): boolean {
  if (authority.length === 0 || authority.length > 300) return false;
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close < 1) return false;
    const suffix = authority.slice(close + 1);
    if (suffix === "") return true;
    if (!/^:[1-9][0-9]{0,4}$/.test(suffix)) return false;
    const port = Number(suffix.slice(1));
    return port !== 443 && port <= 65535;
  }
  const colon = authority.indexOf(":");
  if (colon !== authority.lastIndexOf(":")) return false;
  const host = colon === -1 ? authority : authority.slice(0, colon);
  if (colon !== -1) {
    const portText = authority.slice(colon + 1);
    if (!/^[1-9][0-9]{0,4}$/.test(portText)) return false;
    const port = Number(portText);
    if (port === 443 || port > 65535) return false;
  }
  if (host.length === 0) return false;
  if (/^[0-9.]+$/.test(host)) {
    const parts = host.split(".");
    return parts.length === 4 && parts.every(
      (part) => /^(?:0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255,
    );
  }
  if (host.length > 253) return false;
  const labels = host.split(".");
  if (!labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return false;
  const last = labels[labels.length - 1];
  return !/^[0-9]+$/.test(last) && !/^0x[0-9a-f]*$/.test(last);
}

function canonicalHttpsOrigin(value: string): boolean {
  if (!value.startsWith("https://") || /\s/.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.origin !== value) return false;
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return false;
  return validAuthority(value.slice("https://".length));
}

export function canonicalOrigin(value: unknown, currentOrigin: string): string | null {
  if (typeof value !== "string" || value !== currentOrigin) return null;
  return canonicalHttpsOrigin(value) ? value : null;
}

function exactRecord(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const names = Object.keys(value);
  return names.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

export function parsePrivateEntryPayload(value: unknown, currentOrigin: string): PrivateEntry | null {
  if (!exactRecord(value, ["origin", "rows"])) return null;
  const origin = canonicalOrigin(value.origin, currentOrigin);
  if (origin === null) return null;
  const rows = value.rows;
  if (!Array.isArray(rows)) return null;
  const side = rows.length;
  if (side < 21 || side > 177 || (side - 21) % 4 !== 0) return null;
  let dark = 0;
  let light = 0;
  for (let index = 0; index < side; index++) {
    const row = rows[index];
    if (typeof row !== "string" || row.length !== side || /[^01]/.test(row)) return null;
    for (let column = 0; column < side; column++) {
      if (row[column] === "1") dark++;
      else light++;
    }
  }
  if (dark === 0 || light === 0) return null;
  return Object.freeze({ origin, rows: Object.freeze([...rows]) });
}

export type QrGeometry = Readonly<{
  side: number;
  extent: number;
  viewBox: string;
  path: string;
}>;

export function qrGeometry(rows: readonly string[]): QrGeometry {
  const side = rows.length;
  const extent = side + QR_QUIET_ZONE * 2;
  let path = "";
  for (let y = 0; y < side; y++) {
    const row = rows[y];
    let x = 0;
    while (x < side) {
      if (row[x] !== "1") {
        x++;
        continue;
      }
      let end = x + 1;
      while (end < side && row[end] === "1") end++;
      path += `M${x} ${y}h${end - x}v1h-${end - x}z`;
      x = end;
    }
  }
  return Object.freeze({
    side,
    extent,
    viewBox: `${-QR_QUIET_ZONE} ${-QR_QUIET_ZONE} ${extent} ${extent}`,
    path,
  });
}

function jsonResponse(response: Response): boolean {
  return response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "application/json";
}

export async function requestPrivateEntry(
  signal: AbortSignal,
  currentOrigin: string,
  request: typeof fetch = fetch,
): Promise<PrivateEntryResult> {
  let response: Response;
  try {
    response = await request(PRIVATE_ENTRY_PATH, {
      method: "GET",
      mode: "same-origin",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      headers: { Accept: "application/json" },
      signal,
    });
  } catch {
    return { ok: false, reason: "network" };
  }
  if (response.status === 404) return { ok: false, reason: "unavailable" };
  if (response.status === 401) return { ok: false, reason: "auth" };
  if (response.status === 403) return { ok: false, reason: "forbidden" };
  if (response.status !== 200) return { ok: false, reason: "server" };
  if (!jsonResponse(response)) return { ok: false, reason: "invalid" };
  try {
    const entry = parsePrivateEntryPayload(await response.json(), currentOrigin);
    return entry ? { ok: true, entry } : { ok: false, reason: "invalid" };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}
