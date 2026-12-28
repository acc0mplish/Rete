import type { AssetRecord, Inventory, InventoryResult, ManagementSession } from "./contracts.ts";

export type AssetReadRow = {
  id: string;
  expected: number | null;
  record: AssetRecord | null;
  asOf: string;
};

const BATCH_SIZE = 20;
const MAX_ROWS = 100;
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;

export async function readAssetBatches(
  inventory: Pick<Inventory, "getAssetBatch">,
  session: ManagementSession,
  rows: readonly { id: string; expected: number | null }[],
  signal: AbortSignal,
): Promise<InventoryResult<readonly AssetReadRow[]>> {
  if (rows.length === 0 || rows.length > MAX_ROWS) return UNAVAILABLE;

  try {
    if (new Set(rows.map(row => row.id)).size !== rows.length) return UNAVAILABLE;

    const { scopeRevision } = session;
    const sites = new Set(session.scope.sites.map(site => site.id));
    const output: AssetReadRow[] = [];
    for (let offset = 0; offset < rows.length; offset += BATCH_SIZE) {
      if (signal.aborted) return UNAVAILABLE;

      const batch = rows.slice(offset, offset + BATCH_SIZE);
      const result = await inventory.getAssetBatch?.(batch.map(row => row.id), {
        scopeRevision,
        signal,
        ...(session.assetBatchFirstReceiptSupported === true ? { includeFirstReceipt: true } : {}),
      });
      if (!result) return UNAVAILABLE;
      // Keep request errors visible even when the caller cancelled during the request.
      if (!result.ok) return result;

      const data = result.data;
      if (data.scopeRevision !== scopeRevision) {
        return { ok: false, error: { status: 403, code: "forbidden" } };
      }
      if (signal.aborted || !Array.isArray(data.items) || data.items.length !== batch.length ||
        typeof data.asOf !== "string" || data.asOf.trim() === "") {
        return UNAVAILABLE;
      }

      for (const [index, { id, expected }] of batch.entries()) {
        const item = data.items[index];
        if (!item || item.id !== id || (item.record !== null && !sites.has(item.record?.siteId))) {
          return UNAVAILABLE;
        }
        output.push({ id, expected, record: item.record, asOf: data.asOf });
      }
    }
    return { ok: true, data: output };
  } catch {
    return UNAVAILABLE;
  }
}
