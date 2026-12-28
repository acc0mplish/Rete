export function displayRemaining(
  expiresAt: number, initialWall: number, initialMono: number, wall: number, mono: number,
): number {
  if (!Number.isSafeInteger(expiresAt) || !Number.isSafeInteger(initialWall) ||
      !Number.isSafeInteger(wall) || !Number.isFinite(initialMono) || !Number.isFinite(mono) ||
      initialWall < 0 || initialMono < 0 || wall < initialWall || mono < initialMono) return 0;

  const initialRemaining = expiresAt - initialWall;
  if (initialRemaining <= 0 || initialRemaining > 600_000) return 0;

  return Math.max(0, Math.min(expiresAt - wall, initialRemaining - (mono - initialMono)));
}
