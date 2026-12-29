type FrameGrant = Readonly<{
  sessionId: string;
  screen: HTMLDivElement;
  canvas: HTMLCanvasElement;
  // The trusted provider checks live session, surface, consent and policy together.
  isAuthorized: () => boolean;
  // Notify synchronously on any withdrawal or surface invalidation.
  subscribeRevocation: (revoke: () => void) => () => void;
}>;

declare const capabilityBrand: unique symbol;
export type MinimapFrameCapability = { readonly [capabilityBrand]: true };
const grants = new WeakMap<MinimapFrameCapability, FrameGrant>();

/** For a trusted provider with an explicit capture grant for these exact nodes. */
export function createMinimapFrameCapability(grant: FrameGrant): MinimapFrameCapability {
  const capability = Object.freeze({}) as MinimapFrameCapability;
  grants.set(capability, { ...grant });
  return capability;
}

/** Draw one local overview per mount. Withdrawal is terminal for this binding. */
export function mountMinimapFrame(
  target: HTMLCanvasElement,
  host: HTMLDivElement,
  screen: HTMLDivElement,
  sessionId: string,
  capability: MinimapFrameCapability,
): () => void {
  const grant = grants.get(capability);
  // Never modify the supplied source, even if a caller passes it as the target.
  if (screen.contains(target) || target === grant?.canvas) return () => {};

  const clear = () => {
    target.hidden = true;
    target.width = 0;
    target.height = 0;
  };
  clear();
  if (!grant || grant.sessionId !== sessionId || grant.screen !== screen) return clear;

  const { canvas } = grant;
  const doc = screen.ownerDocument;
  const view = doc.defaultView;
  let stopped = false;
  let unsubscribe: (() => void) | undefined;
  let observer: MutationObserver | undefined;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clear();
    observer?.disconnect();
    doc.removeEventListener("visibilitychange", checkVisibility);
    view?.removeEventListener("pagehide", stop);
    const release = unsubscribe;
    unsubscribe = undefined;
    try {
      release?.();
    } catch {
      // The overview is already cleared. Provider cleanup cannot restore it.
    }
  };
  const checkVisibility = () => {
    if (doc.hidden) stop();
  };
  const mounted = () =>
    host.isConnected && target.isConnected && target.ownerDocument === doc &&
    screen.parentElement === host && screen.contains(canvas);
  const invalidate = () => {
    grants.delete(capability);
    stop();
  };

  try {
    if (!view || !(canvas instanceof view.HTMLCanvasElement) ||
        !mounted() || doc.hidden || grant.isAuthorized() !== true) {
      stop();
      return stop;
    }
    const release = grant.subscribeRevocation(invalidate);
    if (stopped) {
      release();
      return stop;
    }
    if (typeof release !== "function") {
      stop();
      return stop;
    }
    unsubscribe = release;

    // Also invalidate if a bound node is removed and reinserted in one turn.
    const parents = new Set<Node>();
    for (const node of [canvas, target]) {
      for (let current: Node | null = node; current?.parentNode; current = current.parentNode) {
        parents.add(current);
      }
    }
    const detached = (records: MutationRecord[]) => records.some(({ removedNodes }) =>
      Array.from(removedNodes).some((node) => parents.has(node)));
    observer = new view.MutationObserver((records) => {
      if (!mounted() || detached(records)) invalidate();
    });
    for (const node of parents) observer.observe(node.parentNode!, { childList: true });
    doc.addEventListener("visibilitychange", checkVisibility);
    view.addEventListener("pagehide", stop);

    const { width, height } = canvas;
    if (!width || !height) {
      stop();
      return stop;
    }
    const scale = Math.min(1, 144 / width, 88 / height);
    target.width = Math.max(1, Math.floor(width * scale));
    target.height = Math.max(1, Math.floor(height * scale));
    const context = target.getContext("2d");
    if (!context || grant.isAuthorized() !== true || stopped || !grants.has(capability) || doc.hidden) {
      stop();
      return stop;
    }
    if (!mounted() || detached(observer.takeRecords())) {
      invalidate();
      return stop;
    }
    context.drawImage(canvas, 0, 0, target.width, target.height);
    target.hidden = false;
  } catch {
    stop();
  }
  return stop;
}
