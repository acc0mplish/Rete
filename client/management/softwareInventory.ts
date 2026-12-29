export type SoftwareSnapshot = {
  deviceId: string;
  generation: number;
  observedAt: number;
  software: { productId: string; version: string }[];
  os: "windows" | "macos" | "linux";
  arch: "x64" | "arm64" | "x86";
  memoryBand: "under-4-gib" | "4-to-8-gib" | "8-to-16-gib" | "16-to-32-gib" | "32-plus-gib";
};

export type SoftwareQuery = Record<string, never> | { productId: string; version: string };
export type SoftwareRow = { deviceId: string; status: "reported" | "unreported" | "rejected" };
export type SoftwareDetail = SoftwareRow & { snapshot: SoftwareSnapshot | null };
export type SoftwareInventoryReader = {
  list: (query: SoftwareQuery, signal: AbortSignal) =>
    Promise<{ scopeRevision: number; items: SoftwareRow[] }>;
  detail: (deviceId: string, signal: AbortSignal) =>
    Promise<{ scopeRevision: number; row: SoftwareDetail | null }>;
};

export function softwareQuery(productId: string, version: string): SoftwareQuery | null {
  if (productId === "" && version === "") return {};
  if (/^(?:test|fixture)-[a-z0-9][a-z0-9_-]{0,55}$/u.exec(productId)?.[0] !== productId ||
      /^(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){0,3}$/u.exec(version)?.[0] !== version) {
    return null;
  }
  return { productId, version };
}

export function currentSoftwareDetail(
  response: Awaited<ReturnType<SoftwareInventoryReader["detail"]>>,
  scopeRevision: number,
  deviceId: string,
): SoftwareDetail | null {
  const { row } = response;
  if (response.scopeRevision !== scopeRevision || row?.deviceId !== deviceId) return null;
  if (row.status === "reported") return row.snapshot?.deviceId === deviceId ? row : null;
  return (row.status === "unreported" || row.status === "rejected") && row.snapshot === null ? row : null;
}
