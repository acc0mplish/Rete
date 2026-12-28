import { resolveLockPolicy, type LockInputs } from './appLockPolicy.ts';
import { startLock, stepLock, type LockEvent, type LockState } from './appLockState.ts';

export function createAppLockController(
  inputs: LockInputs,
  verify: () => Promise<boolean>,
  recover: () => Promise<void>,
  now: () => number,
) {
  function readClock(): number {
    try {
      return now();
    } catch {
      return Number.NaN;
    }
  }

  const policy = resolveLockPolicy(inputs);
  let state = startLock(policy, policy.mode === 'armed' ? readClock() : 0);
  let recovering = false;
  const listeners = new Set<() => void>();

  function publish(next: LockState): void {
    if (next === state) return;
    if (next.phase === 'locked' && state.phase === 'locked' &&
        next.now === state.now && next.challenge === state.challenge && next.idleMs === state.idleMs) return;
    if (next.phase === 'open' && state.phase === 'open' &&
        next.now === state.now && next.deadline === state.deadline && next.idleMs === state.idleMs) return;

    state = next;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // A subscriber cannot interrupt a lock transition.
      }
    }
  }

  function dispatch(type: Exclude<LockEvent['type'], 'result' | 'begin'>): void {
    if (state.phase === 'off' || state.phase === 'blocked') return;
    const time = readClock();
    publish(stepLock(state, { type, now: time }));
  }

  function tightenIdleLimit(maxIdleMs: number): void {
    if (state.phase === 'blocked') return;
    if (state.phase === 'off' || !Number.isSafeInteger(maxIdleMs) ||
        maxIdleMs < 1_000 || maxIdleMs > 86_400_000) {
      publish({ phase: 'blocked', challenge: null });
      return;
    }

    const time = readClock();
    // The clock callback can reenter the controller. Use the latest policy.
    const current = getSnapshot();
    if (current.phase !== 'open' && current.phase !== 'locked') return;
    const next = stepLock(current, { type: maxIdleMs < current.idleMs ? 'hide' : 'tick', now: time });
    publish(next.phase === 'locked' && maxIdleMs < next.idleMs
      ? { ...next, idleMs: maxIdleMs }
      : next);
  }

  async function unlock(): Promise<void> {
    if (recovering || state.phase !== 'locked' || state.challenge !== null) return;
    const previous = state;
    const time = readClock();
    if (recovering || state !== previous) return;

    const pending = stepLock(state, { type: 'begin', now: time });
    publish(pending);
    const challenge = pending.challenge;
    if (challenge === null || getSnapshot().challenge !== challenge) return;

    let verified = false;
    try {
      verified = await verify();
    } catch {
      // Verifier errors take the same path as a rejected verification.
    }
    if (getSnapshot().challenge !== challenge) return;
    const finishedAt = readClock();
    if (getSnapshot().challenge !== challenge) return;
    publish(stepLock(state, { type: 'result', now: finishedAt, challenge, verified }));
  }

  async function requestRecovery(): Promise<void> {
    if (recovering || state.phase === 'off' || state.phase === 'blocked') return;
    recovering = true;
    try {
      dispatch('recover');
      if (getSnapshot().phase === 'locked') await recover();
    } catch {
      // Recovery errors leave the controller locked.
    } finally {
      recovering = false;
    }
  }

  function getSnapshot(): LockState {
    return state;
  }

  function canRender(): boolean {
    const previous = state;
    if (previous.phase === 'off') return true;
    if (previous.phase !== 'open') return false;

    const time = readClock();
    return state === previous && Number.isSafeInteger(time) &&
      time >= previous.now && time < previous.deadline;
  }

  return {
    getSnapshot,
    canRender,
    subscribe(listener: () => void): () => void {
      const subscription = () => listener();
      listeners.add(subscription);
      return () => { listeners.delete(subscription); };
    },
    unlock,
    tightenIdleLimit,
    recover: requestRecovery,
    hide: () => dispatch('hide'),
    tick: () => dispatch('tick'),
    activity: () => dispatch('activity'),
  };
}
