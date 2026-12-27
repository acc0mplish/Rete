import type { LockPolicy } from './appLockPolicy.ts';

export type LockState =
  | { readonly phase: 'off' | 'blocked'; readonly challenge: null }
  | {
      readonly phase: 'locked';
      readonly challenge: symbol | null;
      readonly idleMs: number;
      readonly now: number;
    }
  | {
      readonly phase: 'open';
      readonly challenge: null;
      readonly idleMs: number;
      readonly now: number;
      readonly deadline: number;
    };

export type LockEvent =
  | { type: 'tick' | 'activity' | 'hide' | 'begin' | 'recover'; now: number }
  | { type: 'result'; now: number; challenge: symbol; verified: boolean };

export function startLock(policy: LockPolicy, now: number): LockState {
  if (policy.mode !== 'armed') return { phase: policy.mode, challenge: null };
  if (!Number.isSafeInteger(now) || now < 0) return { phase: 'blocked', challenge: null };
  return { phase: 'locked', challenge: null, idleMs: policy.idleMs, now };
}

export function stepLock(state: LockState, event: LockEvent): LockState {
  if (state.phase !== 'locked' && state.phase !== 'open') return state;

  const { now } = event;
  const { idleMs } = state;
  if (!Number.isSafeInteger(now) || now < state.now) {
    return { phase: 'blocked', challenge: null };
  }

  if (
    (state.phase === 'open' && now >= state.deadline) ||
    event.type === 'hide' ||
    event.type === 'recover'
  ) {
    return { phase: 'locked', challenge: null, idleMs, now };
  }

  if (state.phase === 'locked') {
    if (event.type === 'begin') return { ...state, now, challenge: Symbol() };
    if (event.type !== 'result' || state.challenge === null || event.challenge !== state.challenge) {
      return { ...state, now };
    }
    if (event.verified !== true) return { ...state, now, challenge: null };
  } else if (event.type !== 'activity') {
    return { ...state, now };
  }

  const deadline = now + idleMs;
  if (!Number.isSafeInteger(deadline)) return { phase: 'blocked', challenge: null };
  return { phase: 'open', challenge: null, idleMs, now, deadline };
}

export function canReveal(state: LockState): boolean {
  return state.phase === 'off' || state.phase === 'open';
}
