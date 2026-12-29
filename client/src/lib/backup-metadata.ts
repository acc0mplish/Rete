import type { SavedDevice } from "./api";
import { MAX_DEVICES } from "./devices.ts";
import type { ToolbarPreferences } from "./toolbar-preferences";

export type BackupMetadata = {
  version: 1;
  toolbar: ToolbarPreferences;
  devices: { ref: string; view: number }[];
};

export type BackupPlan = {
  before: ToolbarPreferences;
  after: ToolbarPreferences;
  skipped: number;
  changes: { index: number; before: number; after: number }[];
};

const toolbarKeys = ["autoHide", "stats", "encoder"] as const;
const views = new Set([-1, 0, 50, 75, 100, 150, 200, 250, 300, 350, 400]);
const refDomain = "rete.backup.device-ref.v1\0";

function invalid(): never {
  throw new Error("Invalid backup metadata");
}

function ownValue(object: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

function exactRecord(value: unknown, keys: readonly string[]): object {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length !== keys.length || !keys.every(key => ownKeys.includes(key))) invalid();
  return value;
}

function readToolbar(value: unknown): ToolbarPreferences {
  const object = exactRecord(value, toolbarKeys);
  const autoHide = ownValue(object, "autoHide");
  const stats = ownValue(object, "stats");
  const encoder = ownValue(object, "encoder");
  if (typeof autoHide !== "boolean" || typeof stats !== "boolean" || typeof encoder !== "boolean") invalid();
  return { autoHide, stats, encoder };
}

function isRef(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && !/[^0-9a-f]/.test(value);
}

function isView(value: unknown): value is number {
  return typeof value === "number" && views.has(value);
}

export function parseBackup(value: unknown): BackupMetadata {
  try {
    const object = exactRecord(value, ["version", "toolbar", "devices"]);
    if (ownValue(object, "version") !== 1) invalid();
    const toolbar = readToolbar(ownValue(object, "toolbar"));
    const rows = ownValue(object, "devices");
    if (!Array.isArray(rows) || Object.getPrototypeOf(rows) !== Array.prototype) invalid();
    const length = ownValue(rows, "length");
    if (typeof length !== "number" || length > MAX_DEVICES || Reflect.ownKeys(rows).length !== length + 1) invalid();
    const devices: BackupMetadata["devices"] = [];
    const refs = new Set<string>();
    for (let index = 0; index < length; index++) {
      const row = exactRecord(ownValue(rows, index), ["ref", "view"]);
      const ref = ownValue(row, "ref");
      const view = ownValue(row, "view");
      if (!isRef(ref) || !isView(view) || refs.has(ref)) invalid();
      refs.add(ref);
      devices.push({ ref, view: view === 0 ? 0 : view });
    }
    return { version: 1, toolbar, devices };
  } catch {
    return invalid();
  }
}

function readView(device: object): number | null {
  const descriptor = Object.getOwnPropertyDescriptor(device, "viewStyle");
  if (!descriptor) return "viewStyle" in device ? null : 0;
  if (!Object.hasOwn(descriptor, "value")) return null;
  const style: unknown = descriptor.value;
  if (style == null) return 0;
  if (typeof style !== "object") return null;
  const mode = ownValue(style, "mode");
  if (mode === "localFit") return -1;
  const percent = ownValue(style, "percent");
  return mode === "native" && isView(percent) && percent > 0 ? percent : null;
}

function snapshotDevices(devices: readonly SavedDevice[]) {
  const counts = new Map<string, number>();
  const rows: { index: number; key: string; view: number }[] = [];
  for (let index = 0; index < devices.length; index++) {
    const device = ownValue(devices, index);
    if (typeof device !== "object" || device === null) continue;
    const hostKey = ownValue(device, "hostKey");
    if (typeof hostKey !== "string") continue;
    const key = hostKey.trim().toLowerCase();
    if (!isRef(key)) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    const view = readView(device);
    if (view !== null) rows.push({ index, key, view });
  }
  return rows.filter(row => counts.get(row.key) === 1);
}

async function deviceRef(key: string): Promise<string> {
  const bytes = new TextEncoder().encode(refDomain + key);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function collectBackup(
  toolbar: ToolbarPreferences,
  devices: readonly SavedDevice[],
): Promise<BackupMetadata> {
  const preferences = readToolbar(toolbar);
  const rows = snapshotDevices(devices);
  if (rows.length > MAX_DEVICES) invalid();
  const entries = await Promise.all(rows.map(async ({ key, view }) => ({ ref: await deviceRef(key), view })));
  return parseBackup({ version: 1, toolbar: preferences, devices: entries });
}

export async function planBackup(
  metadata: BackupMetadata,
  toolbar: ToolbarPreferences,
  devices: readonly SavedDevice[],
): Promise<BackupPlan> {
  const backup = parseBackup(metadata);
  const before = readToolbar(toolbar);
  const rows = snapshotDevices(devices);
  const live = await Promise.all(rows.map(async row => [await deviceRef(row.key), row] as const));
  const byRef = new Map(live);
  const changes: BackupPlan["changes"] = [];
  let skipped = 0;
  for (const { ref, view } of backup.devices) {
    const row = byRef.get(ref);
    if (!row) skipped++;
    else if (row.view !== view) changes.push({ index: row.index, before: row.view, after: view });
  }
  return { before, after: backup.toolbar, skipped, changes };
}
