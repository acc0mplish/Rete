export function appLockAgreement(frontend: number | null, native: unknown): boolean {
  if (frontend === null) return native === undefined;
  return frontend === native
    && Number.isInteger(frontend)
    && frontend >= 1000
    && frontend <= 86_400_000
    && frontend % 1000 === 0;
}
