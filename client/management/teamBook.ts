import type {
  Inventory, InventoryError, LiveInventoryRequest, TeamBookCommand, TeamBookPage,
} from "../src/components/management/contracts.ts";
import { exactRecord, validCount, validTimestamp } from "./groupHealth.ts";

const INVALID = { ok: false, error: { status: 400, code: "invalid-query" } } as const;
const FORBIDDEN = { ok: false, error: { status: 403, code: "forbidden" } } as const;
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;
const HOUR_MS = 3_600_000;

const validId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const validVersion = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const validGrant = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const validLabel = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 80 &&
  value === value.trim() && !/\p{Cc}/u.test(value);

function validCommand(value: unknown): value is TeamBookCommand {
  if (exactRecord(value, ["action", "revision", "id", "editVersion", "teamId"])) {
    return value.action === "share" && validVersion(value.revision) &&
      validId(value.id) && validVersion(value.editVersion) && validId(value.teamId);
  }
  return exactRecord(value, ["action", "revision", "grantId"]) &&
    value.action === "revoke" && validVersion(value.revision) && validGrant(value.grantId);
}

function validPage(value: unknown, admin: boolean, includeCoverage: boolean): value is TeamBookPage {
  const fields = ["scopeRevision", "asOf", "revision", "teams", "items"];
  if (!exactRecord(value, fields) &&
      !(includeCoverage && exactRecord(value, [...fields, "coverage"]))) return false;
  const { scopeRevision, asOf, revision, teams, items } = value;
  if (typeof scopeRevision !== "string" || !scopeRevision || scopeRevision !== scopeRevision.trim() ||
      !validTimestamp(asOf) || (admin ? !validVersion(revision) : revision !== null) ||
      !Array.isArray(teams) || teams.length > (admin ? 100 : 0) ||
      !Array.isArray(items) || items.length > 100) return false;

  const labels = new Map<string, string>();
  let priorTeam = "";
  for (const team of teams) {
    if (!exactRecord(team, ["id", "label"]) || !validId(team.id) ||
        team.id <= priorTeam || !validLabel(team.label)) return false;
    priorTeam = team.id;
    labels.set(team.id, team.label);
  }

  const devices = new Map<string, { siteId: string; generation: number }>();
  const pairs = new Set<string>();
  const now = Date.parse(asOf);
  let priorGrant = "";
  for (const item of items) {
    if (!exactRecord(item, ["grantId", "teamId", "teamLabel", "id", "siteId", "generation", "expiresAt"])) {
      return false;
    }
    const { grantId, teamId, teamLabel, id, siteId, generation, expiresAt } = item;
    if (!validGrant(grantId) || grantId <= priorGrant || !validId(teamId) || !validLabel(teamLabel) ||
        !validId(id) || typeof siteId !== "string" || !siteId.trim() ||
        !validCount(generation) || generation === 0 || !validTimestamp(expiresAt)) return false;

    const remaining = Date.parse(expiresAt) - now;
    const label = labels.get(teamId);
    const device = devices.get(id);
    const pair = `${teamId}:${id}`;
    if (remaining <= 0 || remaining > HOUR_MS || pairs.has(pair) ||
        ((admin || label !== undefined) && label !== teamLabel) ||
        (device && (device.siteId !== siteId || device.generation !== generation))) return false;

    priorGrant = grantId;
    labels.set(teamId, teamLabel);
    devices.set(id, { siteId, generation });
    pairs.add(pair);
  }
  if (!Object.hasOwn(value, "coverage")) return true;
  const { coverage } = value;
  if (!exactRecord(coverage, ["registered", "shared", "unshared"])) return false;
  const { registered, shared, unshared } = coverage;
  return validCount(registered) && validCount(shared) && validCount(unshared) &&
    shared === devices.size && registered - shared === unshared;
}

function reflectsCommand(page: TeamBookPage, command: TeamBookCommand | null): boolean {
  if (command === null) return true;
  if (page.revision === command.revision) return false;
  if (command.action === "revoke") return page.items.every(item => item.grantId !== command.grantId);
  return page.items.some(item => item.id === command.id && item.teamId === command.teamId);
}

export function teamBookRequest(
  api: string, options: RequestInit, responseError: (status: number, code: unknown) => InventoryError,
): NonNullable<Inventory<LiveInventoryRequest>["teamBook"]> {
  return async (body, { scopeRevision, signal, admin, includeCoverage }) => {
    signal.throwIfAborted();
    if (typeof scopeRevision !== "string" || !scopeRevision || scopeRevision !== scopeRevision.trim() ||
        typeof admin !== "boolean") return FORBIDDEN;

    try {
      const withCoverage = includeCoverage === true;
      if (body !== null && (withCoverage || !validCommand(body))) return INVALID;
      if ((body !== null || withCoverage) && !admin) return FORBIDDEN;
      const command = body === null ? null : { ...body };
      const headers = new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": scopeRevision });
      if (withCoverage) headers.set("X-Rete-Team-Coverage", "1");
      const request: RequestInit = { ...options, method: "GET", headers, signal };
      if (command !== null) {
        headers.set("Content-Type", "application/json");
        request.method = "POST";
        request.referrerPolicy = "strict-origin";
        request.body = JSON.stringify(command);
      }

      const response = await fetch(api + "/team-book", request);
      const { status } = response;
      if (status === 401 || status === 403) {
        const error = await response.json().catch(() => null);
        return { ok: false, error: responseError(status, error?.code) };
      }

      signal.throwIfAborted();
      if (status === 409) {
        const error = await response.json();
        signal.throwIfAborted();
        return error?.code === "stale-team-book"
          ? { ok: false, error: { status, code: "stale-team-book" } }
          : UNAVAILABLE;
      }
      if (status !== 200) {
        void response.body?.cancel().catch(() => {});
        return { ok: false, error: responseError(status, undefined) };
      }

      const page: unknown = await response.json();
      signal.throwIfAborted();
      if (!validPage(page, admin, withCoverage)) return UNAVAILABLE;
      if (page.scopeRevision !== scopeRevision) return FORBIDDEN;
      return reflectsCommand(page, command) ? { ok: true, data: page } : UNAVAILABLE;
    } catch {
      signal.throwIfAborted();
      return UNAVAILABLE;
    }
  };
}
