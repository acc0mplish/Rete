export type CaptureScope = Readonly<{
  sessionId: string;
  surfaceId: string;
  grantId: string;
}>;

export type CaptureState = Readonly<{
  active: boolean;
  scope: CaptureScope;
  canvas: HTMLCanvasElement;
  captureConsent: "allow" | "deny" | "unknown";
  captureModule: "allow" | "deny" | "unknown";
  copyModule: "allow" | "deny" | "unknown";
  copyPolicy: "allow" | "deny" | "unknown";
  protection: "clear" | "watermark" | "unknown";
}>;

export type CaptureDenial = "inactive" | "consent" | "module" | "policy" | "protection" |
  "watermark" | "size" | "unavailable";

export const MAX_CAPTURE_EDGE = 4096;
export const MAX_CAPTURE_PIXELS = 4_194_304;

export function validCaptureSize(width: number, height: number): boolean {
  return Number.isInteger(width) && Number.isInteger(height) &&
    width > 0 && height > 0 && width <= MAX_CAPTURE_EDGE && height <= MAX_CAPTURE_EDGE &&
    width * height <= MAX_CAPTURE_PIXELS;
}

export function captureDenial(
  scope: CaptureScope,
  canvas: HTMLCanvasElement,
  state: CaptureState | undefined,
): CaptureDenial | undefined {
  if (!state || state.active !== true || state.canvas !== canvas ||
      !scope.sessionId || !scope.surfaceId || !scope.grantId ||
      state.scope?.sessionId !== scope.sessionId || state.scope.surfaceId !== scope.surfaceId ||
      state.scope.grantId !== scope.grantId) return "inactive";
  if (state.protection === "watermark") return "watermark";
  if (state.protection !== "clear") return "protection";
  if (state.captureConsent !== "allow") return "consent";
  if (state.captureModule !== "allow" || state.copyModule !== "allow") return "module";
  if (state.copyPolicy !== "allow") return "policy";
  if (!validCaptureSize(canvas.width, canvas.height)) return "size";
}

export type SyntheticCaptureGrant = Readonly<{
  scope: CaptureScope;
  canvas: HTMLCanvasElement;
  current: () => CaptureState | undefined;
  // Trusted provider synchronously signals session, surface, grant, or policy changes.
  subscribe: (changed: () => void) => () => void;
}>;

declare const grantBrand: unique symbol;
export type CaptureCapability = { readonly [grantBrand]: true };
const grants = new WeakMap<CaptureCapability, {
  grant: SyntheticCaptureGrant;
  listeners: Set<() => void>;
}>();

/** Only trusted synthetic-frame providers may attest the origin and current approval. */
export function createSyntheticCaptureCapability(grant: SyntheticCaptureGrant): CaptureCapability {
  const capability = Object.freeze({}) as CaptureCapability;
  grants.set(capability, {
    grant: { ...grant, scope: Object.freeze({ ...grant.scope }) },
    listeners: new Set(),
  });
  return capability;
}

export function syntheticCaptureGrant(capability: CaptureCapability) {
  return grants.get(capability)?.grant;
}

export function onCaptureInvalidated(capability: CaptureCapability, listener: () => void) {
  const listeners = grants.get(capability)?.listeners;
  if (listeners) listeners.add(listener);
  else listener();
  return () => listeners?.delete(listener);
}

export function invalidateCaptureCapability(capability: CaptureCapability) {
  const entry = grants.get(capability);
  if (!entry) return;
  grants.delete(capability);
  for (const listener of entry.listeners) {
    try { listener(); } catch { /* One failed reporter must not block other bindings. */ }
  }
  entry.listeners.clear();
}
