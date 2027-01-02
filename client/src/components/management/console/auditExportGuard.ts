import { createContext, useContext, useSyncExternalStore } from "react";

export type AuditExportGateSnapshot = {
  readonly signal: AbortSignal;
  readonly epoch: number;
  readonly usable: boolean;
};

export type AuditExportGate = {
  readonly getSnapshot: () => AuditExportGateSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly invalidate: () => void;
  readonly reset: () => void;
};

export function createAuditExportGate(): AuditExportGate {
  let controller = new AbortController();
  let epoch = 0;
  let usable = false;
  let snapshot: AuditExportGateSnapshot = { signal: controller.signal, epoch, usable };
  const listeners = new Set<() => void>();
  const publish = (next: AuditExportGateSnapshot) => {
    snapshot = next;
    for (const listener of [...listeners]) listener();
  };
  const getSnapshot = () => snapshot;
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const invalidate = () => {
    if (!controller.signal.aborted) controller.abort();
    usable = false;
    epoch += 1;
    publish({ signal: controller.signal, epoch, usable });
  };
  const reset = () => {
    if (!controller.signal.aborted) controller.abort();
    controller = new AbortController();
    usable = true;
    epoch += 1;
    publish({ signal: controller.signal, epoch, usable });
  };
  return { getSnapshot, subscribe, invalidate, reset };
}

const DEFAULT_SNAPSHOT: AuditExportGateSnapshot = {
  signal: new AbortController().signal,
  epoch: 0,
  usable: true,
};

const noopSubscribe = () => () => {};
const getDefaultSnapshot = () => DEFAULT_SNAPSHOT;

export const AuditExportGuardContext = createContext<AuditExportGate | null>(null);

export function useAuditExportGuard(): {
  readonly gate: AuditExportGate | null;
  readonly state: AuditExportGateSnapshot;
} {
  const gate = useContext(AuditExportGuardContext);
  const state = useSyncExternalStore(
    gate ? gate.subscribe : noopSubscribe,
    gate ? gate.getSnapshot : getDefaultSnapshot,
    gate ? gate.getSnapshot : getDefaultSnapshot,
  );
  return { gate, state };
}
