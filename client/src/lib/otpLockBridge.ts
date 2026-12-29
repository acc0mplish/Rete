import type { createAppLockController } from "./appLockController.ts";

type Controller = ReturnType<typeof createAppLockController>;
type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

const mutationTimeoutMs = 3_000;
const verificationTimeoutMs = 90_000;

export function createOtpLockBridge(invoke: Invoke) {
  let unmount: (() => void) | undefined;
  let mountedController: Controller | undefined;
  let mutations = Promise.resolve();

  async function invokeWithin(command: string, args: Record<string, unknown>, timeoutMs: number) {
    const startedAt = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("OTP lock IPC timed out")), timeoutMs);
      });
      const result = await Promise.race([invoke(command, args), timeout]);
      // A queued IPC response can run before an overdue timer.
      const settledAt = performance.now();
      if (!Number.isFinite(startedAt) || !Number.isFinite(settledAt) ||
          settledAt < startedAt || settledAt - startedAt >= timeoutMs) {
        throw new Error("OTP lock IPC timed out");
      }
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  async function mutate(action: { cmd: "dropOtpAccess" } | { cmd: "prepareOtpAccess"; requestId: string }) {
    const result = await invokeWithin("app_action", { action }, mutationTimeoutMs);
    return result === null || result === undefined;
  }

  // A replacement mount shares this queue with the old mount. OS verification
  // stays outside it, so even a hung verifier cannot delay revocation.
  function enqueueMutation(run: () => Promise<boolean>) {
    const result = mutations.then(run).catch(() => false);
    mutations = result.then(() => {});
    return result;
  }

  function drop() {
    void enqueueMutation(() => mutate({ cmd: "dropOtpAccess" }));
  }

  function mount(controller: Controller) {
    unmount?.();
    controller.hide();
    mountedController = controller;
    drop();

    let previous = controller.getSnapshot();
    const unsubscribe = controller.subscribe(() => {
      const current = controller.getSnapshot();
      const wasExposed = previous.phase === "open" || previous.challenge !== null;
      previous = current;
      if (wasExposed && current.phase !== "open" && current.challenge === null) drop();
    });

    function dispose() {
      if (unmount !== dispose) return;
      unmount = undefined;
      mountedController = undefined;
      drop();
      unsubscribe();
      controller.hide();
    }
    unmount = dispose;
    return dispose;
  }

  async function verify(controller: Controller): Promise<boolean> {
    const mountAtStart = unmount;
    const { challenge } = controller.getSnapshot();
    const isCurrent = () => mountAtStart !== undefined && unmount === mountAtStart &&
      mountedController === controller && challenge !== null &&
      controller.getSnapshot().challenge === challenge;
    if (!isCurrent()) return false;

    const requestId = globalThis.crypto.randomUUID();
    const prepared = await enqueueMutation(async () => {
      if (!isCurrent() || !await mutate({ cmd: "dropOtpAccess" }) || !isCurrent()) return false;
      return mutate({ cmd: "prepareOtpAccess", requestId });
    });
    if (!prepared || !isCurrent()) return false;

    try {
      const verified = await invokeWithin("verify_app_owner", { requestId }, verificationTimeoutMs);
      return verified === true && isCurrent();
    } catch {
      return false;
    }
  }

  return { mount, verify };
}
