type Listen = (event: string, handler: () => void) => Promise<() => void>;
type Status = "pending" | "failed" | "ready";

function dispose(stop: () => void) {
  try {
    void Promise.resolve(stop()).catch(() => {});
  } catch {
    // The callback is already inert even if native cleanup fails.
  }
}

export function createOtpLockSubscription(listen: Listen, hide: () => void) {
  let status: Status = "pending";
  let mounted: symbol | undefined;
  let cancel: (() => void) | undefined;
  const listeners = new Set<() => void>();

  function publish(next: Status) {
    status = next;
    for (const listener of listeners) listener();
  }

  function start() {
    let active = true;
    let stop: (() => void) | undefined;
    const timer = setTimeout(fail, 3_000);
    cancel = () => {
      active = false;
      clearTimeout(timer);
      if (stop) dispose(stop);
    };

    function fail() {
      if (!active) return;
      active = false;
      clearTimeout(timer);
      hide();
      publish("failed");
    }

    publish("pending");
    try {
      void listen("rete-otp-lock", () => {
        if (active) hide();
      }).then((unlisten) => {
        if (typeof unlisten !== "function") return fail();
        if (!active) return dispose(unlisten);
        clearTimeout(timer);
        stop = unlisten;
        hide();
        publish("ready");
      }, fail);
    } catch {
      fail();
    }
  }

  return {
    getSnapshot: () => status,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    mount() {
      cancel?.();
      const session = Symbol();
      mounted = session;
      hide();
      start();
      return () => {
        if (mounted !== session) return;
        mounted = undefined;
        cancel?.();
        cancel = undefined;
        publish("pending");
        hide();
      };
    },
    async verify(check: () => Promise<boolean>) {
      const session = mounted;
      return !!session && status === "ready" && await check() &&
        mounted === session && status === "ready";
    },
    retry() {
      if (mounted && status === "failed") start();
    },
  };
}
