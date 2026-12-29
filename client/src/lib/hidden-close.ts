import type { Session } from "./store";
import type { SessionTarget } from "./api";

export type PendingOpen = { retry?: boolean; finish?: (sid: number | undefined) => void };
const lateDisconnect = new WeakMap<Session, { sid: number; epoch: number | undefined }>();

// A closed event can precede the connect reply and its late SID.
export function disconnectParked(target: Session, link: SessionTarget["link"], confirm: () => void,
  acknowledged: () => boolean, disposed: () => boolean, unopened = () => false): Promise<void> | null {
  const pending = target.pendingConnect, epoch = link.transportEpoch;
  function finish() {
    target.sid = null;
    target.state = "closed";
    lateDisconnect.delete(target);
    confirm();
  }
  function send() {
    if (disposed() || target.pendingConnect) return null;
    const late = lateDisconnect.get(target);
    const sid = target.sid ?? (late?.epoch === link.transportEpoch ? late?.sid : undefined);
    if (sid === undefined) {
      if (!acknowledged() && (!unopened() || late)) return null;
      finish();
      return Promise.resolve();
    }
    if (!Number.isSafeInteger(sid) || sid <= 0 || sid > 0xffffffff) return null;
    const sent = link.command({ cmd: "disconnect", sid }, () => {
      if (disposed() || target.pendingConnect) return;
      const drained = late && lateDisconnect.get(target) === late && late.epoch === link.transportEpoch;
      if (target.sid === sid || (target.sid === null && (acknowledged() || drained))) finish();
    });
    if (late === undefined) return sent;
    return sent.then(() => {
      if (!lateDisconnect.has(target)) return;
      if (!acknowledged() || disposed() || target.sid !== null) throw Error("Unconfirmed late disconnect");
      finish();
    });
  }
  if (!pending) return send();
  return new Promise<number | undefined>(resolve => { pending.finish = resolve; }).then(sid => {
    if (sid !== undefined && target.sid === null) lateDisconnect.set(target, { sid, epoch });
    const sent = send();
    if (!sent) throw Error("Unconfirmed hidden disconnect");
    return sent;
  });
}

type Request = { phase: "sending" | "waiting" | "retry" | "releasing"; confirmed: boolean };
const requests = new WeakMap<Session, Request>();

export const hiddenClosePhase = (target: Session) => requests.get(target)?.phase;
export const disconnected = (target: Session) => target.state === "closed" && target.sid === null &&
  !target.pendingConnect && !lateDisconnect.has(target);

// A queued notification alone cannot confirm local teardown.
export function closeHidden(target: Session, current: () => boolean, notify: () => void, remove: () => void) {
  const previous = requests.get(target);
  if (!current() || previous?.phase === "sending" || previous?.phase === "releasing") return;
  const request: Request = { phase: "sending", confirmed: previous?.confirmed ?? disconnected(target) };
  requests.set(target, request);
  const active = () => requests.get(target) === request && current();
  function retry() { if (active()) { request.phase = "retry"; notify(); } }
  function release() {
    if (!active() || !request.confirmed || !disconnected(target) || request.phase === "releasing") return;
    request.phase = "releasing";
    const finish = () => {
      if (!active() || !disconnected(target)) return retry();
      remove();
      requests.delete(target);
    };
    try {
      const result: unknown = target.dispose();
      if (result === undefined) finish();
      else {
        void Promise.resolve(result).then(finish, retry);
        notify();
      }
    } catch { retry(); }
  }
  if (request.confirmed && disconnected(target)) return release();
  notify();
  if (!active()) return;
  try {
    const sent = target.requestHiddenDisconnect(() => {
      if (!active() || !disconnected(target)) return;
      request.confirmed = true;
      if (request.phase === "waiting") release();
    });
    if (!sent) return retry();
    void sent.then(() => {
      if (!active()) return;
      request.phase = "waiting";
      if (request.confirmed && disconnected(target)) release();
      else notify();
    }, retry);
  } catch { retry(); }
}
