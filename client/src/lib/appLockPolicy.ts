export type LockInputs = {
  moduleEnabled: boolean;
  userIdleMs: number | null;
  orgMaxIdleMs: number | null;
  verifierReady: boolean;
  recoveryReady: boolean;
};

export type LockPolicy =
  | { mode: 'off' }
  | { mode: 'blocked' }
  | { mode: 'armed'; idleMs: number };

function isIdleLimit(value: unknown): value is number | null {
  return value === null || (
    typeof value === 'number' && Number.isInteger(value) &&
    value >= 1_000 && value <= 86_400_000
  );
}

const requiredFields = [
  'moduleEnabled', 'userIdleMs', 'orgMaxIdleMs', 'verifierReady', 'recoveryReady',
] as const satisfies readonly (keyof LockInputs)[];

export function resolveLockPolicy(input: unknown): LockPolicy {
  if (typeof input !== 'object' || input === null) {
    return { mode: 'blocked' };
  }

  try {
    if (Array.isArray(input) || !requiredFields.every(field =>
      Object.prototype.hasOwnProperty.call(input, field)
    )) {
      return { mode: 'blocked' };
    }

    const { moduleEnabled, userIdleMs, orgMaxIdleMs, verifierReady, recoveryReady } =
      input as Record<keyof LockInputs, unknown>;
    if (typeof moduleEnabled !== 'boolean' || typeof verifierReady !== 'boolean' ||
        typeof recoveryReady !== 'boolean' || !isIdleLimit(userIdleMs) || !isIdleLimit(orgMaxIdleMs)) {
      return { mode: 'blocked' };
    }

    if (!moduleEnabled) {
      return orgMaxIdleMs === null ? { mode: 'off' } : { mode: 'blocked' };
    }

    const idleMs = userIdleMs === null ? orgMaxIdleMs
      : orgMaxIdleMs === null ? userIdleMs : Math.min(userIdleMs, orgMaxIdleMs);
    if (idleMs === null) {
      return { mode: 'off' };
    }
    if (!verifierReady || !recoveryReady) {
      return { mode: 'blocked' };
    }
    return { mode: 'armed', idleMs };
  } catch {
    return { mode: 'blocked' };
  }
}
