import { BUILD_PROFILE } from "virtual:rete-module-routes";
import { lazy, Suspense, useLayoutEffect, useState, useSyncExternalStore } from "react";
import type { CaptureCapability, CaptureScope } from "../lib/capture-access";
import type { CaptureClipboard } from "../lib/region-capture";
import {
  regionCaptureGuard, regionCapturePageState, regionCaptureSetting,
  watchRegionCapture, watchRegionCapturePage, type RegionCapturePageState,
} from "../lib/region-capture-profile";
import { loadRegionCapture } from "../modules/region-capture-entry";

export type RegionCaptureBoundaryProps = {
  scope: CaptureScope;
  capability: CaptureCapability;
  clipboard: CaptureClipboard;
  lang: "ko" | "en";
};

const Entry = loadRegionCapture && lazy(loadRegionCapture);

export default function RegionCaptureBoundary({ scope, capability, clipboard, lang }: RegionCaptureBoundaryProps) {
  const setting = regionCaptureSetting();
  const enabled = useSyncExternalStore(setting.subscribe, setting.get, setting.get);
  const [page, setPage] = useState<RegionCapturePageState>(() => regionCapturePageState(
    typeof document === "undefined" ? undefined : document,
  ));
  const [, setRevision] = useState(0);

  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    return watchRegionCapturePage(document, (next) => setPage((previous) =>
      previous.hidden === next.hidden && previous.pageHidden === next.pageHidden ? previous : next));
  }, []);

  useLayoutEffect(() => {
    return watchRegionCapture(capability, () => setRevision((value) => value + 1));
  }, [capability, scope.sessionId, scope.surfaceId, scope.grantId]);

  const guard = regionCaptureGuard({
    includedInBuild: Entry !== null,
    profile: BUILD_PROFILE,
    enabled,
    pageHidden: page.pageHidden,
    hidden: page.hidden,
    scope,
    capability,
  });
  if (!Entry || guard !== null) return null;

  const key = `${scope.sessionId}\u0000${scope.surfaceId}\u0000${scope.grantId}`;
  return (
    <Suspense fallback={null}>
      <Entry key={key} scope={scope} capability={capability} clipboard={clipboard} lang={lang} />
    </Suspense>
  );
}
