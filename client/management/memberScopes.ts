import type { MemberScopeItem, MemberScopePage, MemberScopeQuery } from "../src/components/management/contracts.ts";
import { matchesMemberName, validMemberName } from "../src/components/management/memberName.ts";
import { exactRecord, validCount } from "./groupHealth.ts";

const PAGE_SIZE = 20;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const CURSOR = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/;
const GRANT = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const ROLES = ["admin", "viewer"] as const;
const QUERY_FIELDS = new Set<PropertyKey>(["role", "siteId", "member", "cursor", "device", "generation", "team", "name", "grant", "unassigned", "deviceCounts", "devicePresence"]);
const PAGE_FIELDS = ["scopeRevision", "role", "siteId", "member", "counts", "items", "nextCursor"];
const DEVICE_PAGE_FIELDS = [...PAGE_FIELDS, "device", "generation"];
const ITEM_FIELDS = ["id", "label", "role", "siteIds"];
const TEAM_FIELDS_ON_PAGE = ["team", "teams"];
const TEAM_PAGE_FIELDS = [...PAGE_FIELDS, ...TEAM_FIELDS_ON_PAGE];
const DEVICE_TEAM_PAGE_FIELDS = [...DEVICE_PAGE_FIELDS, ...TEAM_FIELDS_ON_PAGE];
const TEAM_ITEM_FIELDS = [...ITEM_FIELDS, "teamIds"];
const TEAM_FIELDS = ["id", "label"];
const CONTROL = /\p{Cc}/u;

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function validId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value);
}

function validDeviceTarget({ device, generation, siteId }: MemberScopeQuery): boolean {
  if (device === undefined && generation === undefined) return true;
  return validId(device) && nonblank(siteId) && typeof generation === "number" &&
    Number.isSafeInteger(generation) && generation > 0;
}

function validTeamTarget({ team }: MemberScopeQuery): boolean {
  return team === undefined || team === "*" || team === "~" || validId(team);
}

function validQuery(query: MemberScopeQuery): boolean {
  const { role, siteId, member, cursor, device, generation, team, name, grant, unassigned, deviceCounts, devicePresence } = query;
  if ((role !== null && !ROLES.includes(role)) || (siteId !== null && !nonblank(siteId)) ||
      (member !== null && !validId(member)) || (cursor !== null && !nonblank(cursor)) ||
      (name !== undefined && !validMemberName(name)) ||
      !validDeviceTarget(query) || !validTeamTarget(query) ||
      Reflect.ownKeys(query).some(key => !QUERY_FIELDS.has(key))) return false;
  if ((deviceCounts !== undefined || Object.hasOwn(query, "deviceCounts")) &&
      (deviceCounts !== true || device !== undefined || generation !== undefined || grant !== undefined)) return false;
  if ((devicePresence !== undefined || Object.hasOwn(query, "devicePresence")) &&
      (deviceCounts !== true || (devicePresence !== "empty" && devicePresence !== "present"))) return false;
  if (unassigned !== undefined || Object.hasOwn(query, "unassigned")) {
    return unassigned === true && role === "viewer" && siteId === null &&
      device === undefined && query.generation === undefined &&
      grant === undefined && !Object.hasOwn(query, "grant");
  }
  if (grant === undefined) return !Object.hasOwn(query, "grant");
  return typeof grant === "string" && grant.length === 36 && GRANT.test(grant) &&
    role === "viewer" && validId(team) && device !== undefined && member === null &&
    name === undefined && !Object.hasOwn(query, "name");
}

export function memberScopesPath(query: MemberScopeQuery): string | null {
  if (!validQuery(query)) return null;
  const { role, siteId, member, cursor, device, generation, team, name, grant, unassigned, deviceCounts, devicePresence } = query;

  const params = new URLSearchParams();
  if (role !== null) params.set("role", role);
  if (siteId !== null) params.set("site", siteId);
  if (member !== null) params.set("member", member);
  if (cursor !== null) params.set("cursor", cursor);
  if (device !== undefined) params.set("device", device);
  if (generation !== undefined) params.set("generation", String(generation));
  if (team !== undefined) params.set("team", team);
  if (name !== undefined) params.set("name", name);
  if (grant !== undefined) params.set("grant", grant);
  if (unassigned === true) params.set("unassigned", "1");
  if (deviceCounts === true) params.set("deviceCounts", "1");
  if (devicePresence !== undefined) params.set("devicePresence", devicePresence);
  return params.size ? "/member-scopes?" + params : "/member-scopes";
}

function readTeamIds(value: unknown): ReadonlySet<string> | null {
  if (!Array.isArray(value) || value.length > 100) return null;
  const ids = new Set<string>();
  let previous: string | undefined;
  for (const team of value) {
    if (!exactRecord(team, TEAM_FIELDS)) return null;
    const { id, label } = team;
    if (!validId(id) || (previous !== undefined && previous >= id) ||
        !nonblank(label) || label.trim() !== label || label.length > 80 || CONTROL.test(label)) return null;
    ids.add(id);
    previous = id;
  }
  return ids;
}

function validMembership(value: unknown, team: string, catalog: ReadonlySet<string>): boolean {
  if (!Array.isArray(value) || value.length > catalog.size) return false;
  let previous: string | undefined;
  for (const id of value) {
    if (!validId(id) || !catalog.has(id) || (previous !== undefined && previous >= id)) return false;
    previous = id;
  }
  if (team === "*") return true;
  return team === "~" ? value.length === 0 : value.includes(team);
}

function validItem(
  value: unknown, query: MemberScopeQuery, catalog: ReadonlySet<string> | undefined,
): value is MemberScopeItem {
  const fields = catalog === undefined ? ITEM_FIELDS : TEAM_ITEM_FIELDS;
  if (!exactRecord(value, query.deviceCounts === true ? [...fields, "deviceCount"] : fields)) return false;
  if (query.deviceCounts === true && !validCount(value.deviceCount)) return false;
  if (query.devicePresence !== undefined && (value.deviceCount === 0) !== (query.devicePresence === "empty")) return false;
  if (catalog !== undefined && !validMembership(value.teamIds, query.team!, catalog)) return false;
  const { id, label, role, siteIds } = value;
  if (!validId(id) || !nonblank(label) || (query.member !== null && id !== query.member) ||
      (query.name !== undefined && !matchesMemberName(label, query.name)) ||
      (query.role !== null && role !== query.role)) return false;
  if (role === "admin") return siteIds === null;
  if (role !== "viewer" || !Array.isArray(siteIds)) return false;
  if (query.deviceCounts === true && siteIds.length === 0 && value.deviceCount !== 0) return false;
  if (query.unassigned === true) return siteIds.length === 0;
  if (query.device !== undefined) return siteIds.length === 1 && siteIds[0] === query.siteId;

  let previous: string | undefined;
  for (const site of siteIds) {
    if (!nonblank(site) || (previous !== undefined && previous >= site)) return false;
    previous = site;
  }
  return query.siteId === null || siteIds.includes(query.siteId);
}

function validPageSize(total: number, size: number, nextCursor: unknown, cursor: string | null): boolean {
  if (cursor === null && size !== Math.min(total, PAGE_SIZE)) return false;
  if (cursor !== null && total <= PAGE_SIZE) return false;
  if (nextCursor === null) return size === (cursor === null ? total : total % PAGE_SIZE || PAGE_SIZE);
  return typeof nextCursor === "string" && nextCursor.length <= 512 && CURSOR.test(nextCursor) &&
    nextCursor !== cursor && size === PAGE_SIZE && total > (cursor === null ? PAGE_SIZE : 2 * PAGE_SIZE);
}

export function validMemberScopePage(value: unknown, query: MemberScopeQuery): value is MemberScopePage {
  if (!validQuery(query)) return false;
  const { name, grant, unassigned, deviceCounts, devicePresence } = query;
  const fields = query.device !== undefined
    ? (query.team !== undefined ? DEVICE_TEAM_PAGE_FIELDS : DEVICE_PAGE_FIELDS)
    : (query.team !== undefined ? TEAM_PAGE_FIELDS : PAGE_FIELDS);
  const hasCoverage = value !== null && typeof value === "object" && "coverage" in value;
  if (hasCoverage && grant === undefined) return false;
  let expectedFields = grant !== undefined ? (hasCoverage ? [...fields, "grant", "coverage"] : [...fields, "grant"]) :
    name !== undefined ? [...fields, "name"] : fields;
  if (unassigned === true) expectedFields = [...expectedFields, "unassigned"];
  if (deviceCounts === true) expectedFields = [...expectedFields, "deviceCounts"];
  if (devicePresence !== undefined) expectedFields = [...expectedFields, "devicePresence"];
  if (!exactRecord(value, expectedFields)) return false;
  if (deviceCounts === true && value.deviceCounts !== true) return false;
  if (devicePresence !== undefined && value.devicePresence !== devicePresence) return false;
  if (unassigned === true && value.unassigned !== true) return false;
  if (grant !== undefined && value.grant !== grant) return false;
  if (name !== undefined && value.name !== name) return false;
  if (query.device !== undefined &&
      (value.device !== query.device || value.generation !== query.generation)) return false;
  let catalog: ReadonlySet<string> | undefined;
  if (query.team !== undefined) {
    if (value.team !== query.team) return false;
    const ids = readTeamIds(value.teams);
    if (ids === null || (query.team !== "*" && query.team !== "~" && !ids.has(query.team))) return false;
    catalog = ids;
  }
  const { scopeRevision, role, siteId, member, counts, items, nextCursor } = value;
  if (!nonblank(scopeRevision) || scopeRevision.trim() !== scopeRevision ||
      role !== query.role || siteId !== query.siteId || member !== query.member ||
      !exactRecord(counts, ROLES) || !Array.isArray(items)) return false;
  const { admin, viewer } = counts;
  if (!validCount(admin) || !validCount(viewer) || (unassigned === true && admin !== 0)) return false;
  if (hasCoverage) {
    const { coverage } = value;
    if (!exactRecord(coverage, ["total", "otherSites", "unassigned"])) return false;
    const { total, otherSites, unassigned } = coverage;
    if (!validCount(total) || !validCount(otherSites) || !validCount(unassigned) ||
        total !== viewer + otherSites + unassigned) return false;
  }
  const total = admin + viewer;
  if (!Number.isSafeInteger(total) || (query.member !== null && total > 1) ||
      (unassigned === true && devicePresence === "present" && total !== 0)) return false;
  const selectedTotal = query.role === null ? total : query.role === "admin" ? admin : viewer;
  if (!validPageSize(selectedTotal, items.length, nextCursor, query.cursor)) return false;

  const ids = new Set<string>();
  let previous: MemberScopeItem | undefined;
  let admins = 0;
  for (const item of items) {
    if (!validItem(item, query, catalog) || ids.has(item.id)) return false;
    if (previous && (previous.role === item.role ? previous.id >= item.id : previous.role !== "admin")) {
      return false;
    }
    ids.add(item.id);
    if (item.role === "admin") admins++;
    previous = item;
  }
  if (admins > admin || items.length - admins > viewer) return false;
  if (query.role !== null) return true;
  if (query.cursor === null) return admins === Math.min(admin, items.length);
  if (nextCursor === null) return admins === Math.max(0, items.length - viewer);
  return true;
}
