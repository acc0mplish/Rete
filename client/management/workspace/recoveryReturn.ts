export const RECOVERY_RETURN_KEY = "rete.recovery.return";
export const RECOVERY_RETURN_MAX_AGE_MS = 10 * 60 * 1000;
export const RECOVERY_PATH = "/organization/recovery";
export const CLIENTS_ROUTE = "#/manage/clients";

export interface RecoveryReturnStorage {
  getItem(key: string): string | null;
  removeItem(key: string): void;
}

/**
 * Read and remove the single-use recovery return marker. A missing marker or
 * an unavailable storage returns false without throwing.
 */
export function consumeRecoveryReturn(
  storage: RecoveryReturnStorage | null | undefined,
  now: number,
  maxAge = RECOVERY_RETURN_MAX_AGE_MS,
): boolean {
  try {
    if (!storage) return false;
    const marker = storage.getItem(RECOVERY_RETURN_KEY);
    storage.removeItem(RECOVERY_RETURN_KEY);
    if (marker === null || !/^[0-9]+$/.test(marker)) return false;
    const timestamp = Number(marker);
    if (!Number.isSafeInteger(timestamp)) return false;
    const age = now - timestamp;
    return age >= 0 && age <= maxAge;
  } catch {
    return false;
  }
}

export interface RecoveryReturnContext {
  readonly enabled: boolean;
  readonly marker: boolean;
  readonly ready: boolean;
  readonly logoutFailed: boolean;
  readonly enteredAtRoot: boolean;
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

/**
 * Only a recovery-enabled deployment, with a fresh marker consumed from the
 * console root (or the clients landing hash), returns to the recovery page.
 */
export function shouldReturnToRecovery(context: RecoveryReturnContext): boolean {
  return context.enabled && context.marker && context.ready && !context.logoutFailed &&
    context.enteredAtRoot && context.pathname === "/" && context.search === "" &&
    (context.hash === "" || context.hash === CLIENTS_ROUTE);
}
