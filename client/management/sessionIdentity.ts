export const SESSION_REVISION_HEADER = "X-Rete-Session-Revision";

export function validSessionRevision(value: unknown): value is string {
  return typeof value === "string" && value.length === 32 && /^[0-9a-f]{32}$/.test(value);
}
