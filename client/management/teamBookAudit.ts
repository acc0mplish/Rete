import type { TeamBookAuditItem, TeamBookAuditPage, TeamBookAuditQuery } from "../src/components/management/contracts.ts";
import { exactRecord, validCount, validTimestamp } from "./groupHealth.ts";

const PAGE_SIZE = 20;
const HOUR_MS = 3_600_000;
const QUERY_FIELDS = ["device", "team", "action", "cursor"] as const;
const GENERATION_QUERY_FIELDS = [...QUERY_FIELDS, "generation"];
const PAGE_FIELDS = ["scopeRevision", "device", "team", "action", "total", "items", "nextCursor"];
const GENERATION_PAGE_FIELDS = [...PAGE_FIELDS, "generation"];
const ITEM_FIELDS = ["action", "recordedAt", "expiresAt", "id", "teamId", "siteId", "generation", "grantId", "actor"];
const GRANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

function validGenerationFilter(query: TeamBookAuditQuery): boolean {
  return !Object.hasOwn(query, "generation") ||
    (validId(query.device) && validCount(query.generation) && query.generation > 0);
}

function validSite(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validGrantId(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && GRANT_ID.test(value);
}

function validGrantFilter(query: TeamBookAuditQuery): boolean {
  return !Object.hasOwn(query, "grant") ||
    (validGrantId(query.grant) && validId(query.device) && validId(query.team) &&
      Object.hasOwn(query, "generation") && Object.hasOwn(query, "site") &&
      validSite(query.site) && query.action === null && query.cursor === null);
}

export function validTeamBookAuditCursor(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value);
}

export function teamBookAuditPath(query: TeamBookAuditQuery): string | null {
  const hasGeneration = query != null && Object.hasOwn(query, "generation");
  const hasSite = query != null && Object.hasOwn(query, "site");
  const hasGrant = query != null && Object.hasOwn(query, "grant");
  const fields: string[] = [...(hasGeneration ? GENERATION_QUERY_FIELDS : QUERY_FIELDS)];
  if (hasSite) fields.push("site");
  if (hasGrant) fields.push("grant");
  if (!exactRecord(query, fields) || !validGenerationFilter(query) ||
      !validGrantFilter(query)) return null;
  const { device, team, action, cursor, site } = query;
  if ((device !== null && !validId(device)) || (team !== null && !validId(team)) ||
      (action !== null && action !== "share" && action !== "revoke") ||
      (cursor !== null && (typeof cursor !== "string" || !cursor.trim()))) return null;

  const params = new URLSearchParams();
  for (const field of QUERY_FIELDS) {
    const value = query[field];
    if (value !== null) params.set(field, value);
  }
  if (hasGeneration) params.set("generation", String(query.generation));
  if (hasSite) {
    if (!validSite(site)) return null;
    params.set("site", site);
  }
  if (hasGrant && validGrantId(query.grant)) params.set("grant", query.grant);
  return params.size ? "/team-book-audit?" + params : "/team-book-audit";
}

function validItem(
  value: unknown,
  query: TeamBookAuditQuery,
  selectedGeneration: number | undefined,
  selectedSite: string | undefined,
): value is TeamBookAuditItem {
  if (!exactRecord(value, ITEM_FIELDS)) return false;
  const { action, recordedAt, expiresAt, id, teamId, siteId, generation, grantId, actor } = value;
  if ((action !== "share" && action !== "revoke") || (actor !== "self" && actor !== "admin") ||
      !validId(id) || !validId(teamId) || !validSite(siteId) ||
      !validCount(generation) || generation === 0 || typeof grantId !== "string" || !GRANT_ID.test(grantId) ||
      !validTimestamp(recordedAt) || !validTimestamp(expiresAt) ||
      (query.device !== null && id !== query.device) || (query.team !== null && teamId !== query.team) ||
      (query.action !== null && action !== query.action) ||
      (selectedGeneration !== undefined && generation !== selectedGeneration) ||
      (selectedSite !== undefined && siteId !== selectedSite)) return false;

  const remaining = Date.parse(expiresAt) - Date.parse(recordedAt);
  return action === "share" ? remaining === HOUR_MS : remaining > 0 && remaining <= HOUR_MS;
}

function validPageSize(total: number, size: number, next: unknown, cursor: string | null): boolean {
  if (cursor === null && size !== Math.min(total, PAGE_SIZE)) return false;
  if (cursor !== null && total <= PAGE_SIZE) return false;
  if (next === null) return size === (cursor === null ? total : total % PAGE_SIZE || PAGE_SIZE);
  return validTeamBookAuditCursor(next) && next !== cursor && size === PAGE_SIZE &&
    total > (cursor === null ? PAGE_SIZE : 2 * PAGE_SIZE);
}

export function validTeamBookAuditPage(value: unknown, query: TeamBookAuditQuery): value is TeamBookAuditPage {
  const hasGeneration = Object.hasOwn(query, "generation");
  const hasSite = Object.hasOwn(query, "site");
  const hasGrant = Object.hasOwn(query, "grant");
  const fields = [...(hasGeneration ? GENERATION_PAGE_FIELDS : PAGE_FIELDS)];
  if (hasSite) fields.push("site");
  if (hasGrant) fields.push("grant");
  if (!validGenerationFilter(query) || !validGrantFilter(query) ||
      !exactRecord(value, fields)) return false;
  const selectedGeneration = hasGeneration ? query.generation : undefined;
  const selectedSite = hasSite ? query.site : undefined;
  if (hasGeneration && value.generation !== selectedGeneration) return false;
  if (hasSite && (!validSite(selectedSite) || value.site !== selectedSite)) return false;
  if (hasGrant && value.grant !== query.grant) return false;
  const { scopeRevision, device, team, action, total, items, nextCursor } = value;
  if (typeof scopeRevision !== "string" || !scopeRevision || scopeRevision.trim() !== scopeRevision ||
      device !== query.device || team !== query.team || action !== query.action ||
      !validCount(total) || !Array.isArray(items) || !validPageSize(total, items.length, nextCursor, query.cursor)) {
    return false;
  }
  if (hasGrant && (total > 2 || nextCursor !== null ||
      (total === 1 && items[0]?.action !== "share"))) return false;

  const grants = new Map<string, TeamBookAuditItem>();
  for (const item of items) {
    if (!validItem(item, query, selectedGeneration, selectedSite) ||
        (hasGrant && item.grantId !== query.grant)) return false;
    const newer = grants.get(item.grantId);
    if (newer && (newer.action !== "revoke" || item.action !== "share" || newer.recordedAt < item.recordedAt ||
        newer.id !== item.id || newer.teamId !== item.teamId || newer.siteId !== item.siteId ||
        newer.generation !== item.generation || newer.expiresAt !== item.expiresAt)) return false;
    grants.set(item.grantId, item);
  }
  return true;
}
