import type { createAppLockController } from './appLockController.ts';

export function otpAccess(
  operation: 'register' | 'display',
  policy: 'allow' | 'deny' | null,
  lock: Pick<ReturnType<typeof createAppLockController>, 'getSnapshot' | 'canRender'> | null,
  ready: boolean,
): 'disabled' | 'locked' | 'denied' | 'unavailable' | 'ready' {
  if ((operation !== 'register' && operation !== 'display') ||
      (policy !== 'allow' && policy !== 'deny')) return 'disabled';
  if (lock === null) return 'locked';

  try {
    const snapshot = lock.getSnapshot();
    if (snapshot.phase !== 'open' || lock.canRender() !== true ||
        lock.getSnapshot() !== snapshot) return 'locked';
  } catch {
    return 'locked';
  }

  if (operation === 'register' && policy === 'deny') return 'denied';
  return ready === true ? 'ready' : 'unavailable';
}
