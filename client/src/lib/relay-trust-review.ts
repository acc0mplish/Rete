export type RelayReview = "address" | "replace" | "unpin";

export function relayReview(
  original: string,
  previous: { fingerprint: string; remembered?: string | null } | undefined,
  server: string,
  fp: string | null,
): RelayReview | null {
  if (!original || !previous || fp === null) return null;

  const trusted = previous.fingerprint || previous.remembered;
  if (!trusted) return null;
  if (previous.fingerprint && !fp) return "unpin";
  if (fp && fp !== trusted) return "replace";
  return server !== original ? "address" : null;
}
