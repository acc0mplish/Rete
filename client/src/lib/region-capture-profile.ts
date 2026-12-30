import {
  captureDenial, onCaptureInvalidated, syntheticCaptureGrant,
  type CaptureCapability, type CaptureDenial, type CaptureScope,
} from "./capture-access.ts";

export const REGION_CAPTURE_SETTING_KEY = "rete.ui.region-capture.v1";
export const REGION_CAPTURE_PROFILES = ["full", "controller"] as const;

export type RegionCaptureProfile = Readonly<{
  includedInBuild?: boolean;
  build?: boolean;
  compiled?: boolean;
  profile?: string | null;
  buildProfile?: string | null;
  enabled?: boolean;
  setting?: boolean;
  userEnabled?: boolean;
  pageHidden?: boolean;
  documentHidden?: boolean;
  hidden?: boolean;
  visible?: boolean;
  scope?: CaptureScope;
  capability?: CaptureCapability | null;
}>;

export type RegionCaptureGuard = CaptureDenial | "disabled" | "setting" | "hidden" | "pagehide";
export type RegionCapturePageState = Readonly<{ hidden: boolean; pageHidden: boolean }>;

export function regionCaptureBuildAllowed(
  flag: unknown,
  profile: string | null | undefined,
): boolean {
  return flag === "1" && REGION_CAPTURE_PROFILES.some((name) => name === profile);
}
export const regionCaptureBuildEnabled = regionCaptureBuildAllowed;

export function regionCaptureSettingEnabled(value: unknown): boolean {
  return value === "1";
}

export function regionCaptureGuard(input: RegionCaptureProfile): RegionCaptureGuard | null {
  const included = input.includedInBuild ?? input.build ?? input.compiled;
  if (included !== true) return "disabled";
  const profile = input.profile ?? input.buildProfile;
  if (profile != null && !REGION_CAPTURE_PROFILES.some((name) => name === profile)) {
    return "disabled";
  }
  const enabled = input.enabled ?? input.setting ?? input.userEnabled;
  if (enabled !== true) return "setting";
  if (input.pageHidden === true) return "pagehide";
  if (input.documentHidden === true || input.hidden === true || input.visible === false) {
    return "hidden";
  }
  if (input.capability !== undefined) {
    const grant = input.capability ? syntheticCaptureGrant(input.capability) : undefined;
    const scope = input.scope;
    if (!grant || !scope) return "inactive";
    if (scope.sessionId !== grant.scope.sessionId || scope.surfaceId !== grant.scope.surfaceId ||
        scope.grantId !== grant.scope.grantId) return "inactive";
    try {
      return captureDenial(scope, grant.canvas, grant.current()) ?? null;
    } catch {
      return "inactive";
    }
  }
  return null;
}

export function allowsRegionCapture(input: RegionCaptureProfile): boolean {
  return regionCaptureGuard(input) === null;
}
export const regionCaptureAllowed = allowsRegionCapture;
export const regionCaptureAvailable = allowsRegionCapture;

type SettingStorage = Pick<Storage, "getItem" | "setItem">;

export function createRegionCaptureSetting(storage: SettingStorage | null) {
  let published: boolean | undefined;
  let revoking = false;
  const listeners = new Set<() => void>();
  const read = () => {
    try {
      return regionCaptureSettingEnabled(storage?.getItem(REGION_CAPTURE_SETTING_KEY));
    } catch {
      return false;
    }
  };
  function get(): boolean {
    if (revoking) return false;
    const live = read();
    published ??= live;
    return live;
  }
  function refresh(event?: Pick<StorageEvent, "key" | "newValue">): boolean {
    if (event && event.key !== null && event.key !== REGION_CAPTURE_SETTING_KEY) return false;
    // A later write may already have restored storage before this revocation arrived.
    const revoke = event && (event.key === null || !regionCaptureSettingEnabled(event.newValue));
    const next = revoke ? false : read();
    const previous = published;
    published = next;
    if (!revoke && previous === next) return false;
    const outer = revoking;
    revoking ||= !next;
    try {
      if (revoke || previous !== undefined) for (const listener of [...listeners]) listener();
    } finally { revoking = outer; }
    return true;
  }
  function set(value: boolean): boolean {
    if (!storage) return false;
    try {
      storage.setItem(REGION_CAPTURE_SETTING_KEY, value ? "1" : "0");
    } catch {
      return false;
    }
    refresh();
    return get() === value;
  }
  function subscribe(listener: () => void): () => void {
    published ??= read();
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }
  return { key: REGION_CAPTURE_SETTING_KEY, get, set, refresh, subscribe };
}

export type RegionCaptureSetting = ReturnType<typeof createRegionCaptureSetting>;

const serverSetting = createRegionCaptureSetting(null);
let browserSetting: RegionCaptureSetting | undefined;

export function regionCaptureSetting(): RegionCaptureSetting {
  if (typeof window === "undefined") return serverSetting;
  if (browserSetting) return browserSetting;
  let storage: Storage | null = null;
  try {
    storage = window.localStorage;
  } catch {
    // Storage can be denied by the browser, which keeps the explicit opt-in off.
  }
  const setting = createRegionCaptureSetting(storage);
  browserSetting = setting;
  if (typeof window.addEventListener === "function") {
    window.addEventListener("storage", (event) => {
      if (event.storageArea && event.storageArea !== storage) return;
      if (event.key === null || event.key === REGION_CAPTURE_SETTING_KEY) setting.refresh(event);
    });
  }
  return setting;
}

export function regionCapturePageState(
  doc: Pick<Document, "hidden"> | null | undefined,
  pageHidden = false,
): RegionCapturePageState {
  return { hidden: doc?.hidden === true || pageHidden, pageHidden };
}

export function watchRegionCapturePage(
  doc: Pick<Document, "hidden" | "addEventListener" | "removeEventListener"> & {
    defaultView?: Pick<Window, "addEventListener" | "removeEventListener"> | null;
  },
  listener: (state: RegionCapturePageState) => void,
): () => void {
  let pageHidden = false;
  const publish = () => listener(regionCapturePageState(doc, pageHidden));
  const hide = () => { pageHidden = true; publish(); };
  const show = () => { pageHidden = false; publish(); };
  const view = doc.defaultView;
  doc.addEventListener("visibilitychange", publish);
  view?.addEventListener("pagehide", hide);
  view?.addEventListener("pageshow", show);
  publish();
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    doc.removeEventListener("visibilitychange", publish);
    view?.removeEventListener("pagehide", hide);
    view?.removeEventListener("pageshow", show);
  };
}

export function watchRegionCapture(
  capability: CaptureCapability,
  listener: () => void,
): () => void {
  const grant = syntheticCaptureGrant(capability);
  const offInvalidated = onCaptureInvalidated(capability, listener);
  let release: (() => void) | undefined;
  if (grant) {
    try {
      const result = grant.subscribe(listener);
      if (typeof result === "function") release = result;
      else listener();
    } catch {
      listener();
    }
  }
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    try { offInvalidated(); } catch { /* The capability is already gone. */ }
    try { release?.(); } catch { /* The provider is already gone. */ }
  };
}
