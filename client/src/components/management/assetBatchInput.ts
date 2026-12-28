import type { AssetRecord } from "./contracts.ts";

export const generationFilters = ["all", "match", "mismatch", "higher", "lower", "unknown", "omitted"] as const;
export type GenerationFilter = (typeof generationFilters)[number];

export function parseAssetBatch(input: string):
  | { ok: true; rows: { id: string; expected: number | null }[] }
  | { ok: false; line: number } {
  const rows: { id: string; expected: number | null }[] = [];
  const seen = new Set<string>();

  for (const [index, raw] of input.split(/\r?\n/).entries()) {
    const row = raw.replace(/^[ \t]+|[ \t]+$/g, "");
    if (row === "") continue;

    const fields = /^([A-Za-z0-9_-]{1,64})(?:[ \t]+([1-9][0-9]*))?$/.exec(row);
    if (!fields || seen.has(fields[1]) || rows.length === 100) {
      return { ok: false, line: index + 1 };
    }

    const [, id, generation] = fields;
    const expected = generation === undefined ? null : Number(generation);
    if (expected !== null && !Number.isSafeInteger(expected)) {
      return { ok: false, line: index + 1 };
    }

    seen.add(id);
    rows.push({ id, expected });
  }

  return rows.length === 0 ? { ok: false, line: 1 } : { ok: true, rows };
}

export function compareAssetGeneration(record: AssetRecord | null, expected: number | null):
  "match" | "mismatch" | "unknown" | "omitted" {
  if (expected === null) return "omitted";
  if (record === null || record.kind === "planned") return "unknown";
  return record.generation === expected ? "match" : "mismatch";
}

export function matchesGeneration(
  record: AssetRecord | null,
  expected: number | null,
  filter: GenerationFilter,
): boolean {
  if (filter === "all") return true;

  const comparison = compareAssetGeneration(record, expected);
  if (filter !== "higher" && filter !== "lower") return comparison === filter;
  if (comparison !== "mismatch" || record === null || record.kind === "planned" || expected === null) {
    return false;
  }

  return filter === "higher" ? record.generation > expected : record.generation < expected;
}
