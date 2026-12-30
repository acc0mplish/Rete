import { useLayoutEffect, useState, type RefObject } from "react";
import { useLang } from "../lib/i18n";
import { regionCaptureSetting } from "../lib/region-capture-profile";
import { watchSessionRegionCapture, type RegionCaptureProvider } from "../lib/region-capture-session";
import type { RemoteSession } from "../lib/session";
import { store } from "../lib/store";
import RegionCaptureBoundary, { type RegionCaptureBoundaryProps } from "./RegionCaptureBoundary";
import "./sessionRegionCapture.css";

export default function SessionRegionCapture({ session, hostRef, provider }: {
  session: RemoteSession;
  hostRef: RefObject<HTMLDivElement | null>;
  provider: RegionCaptureProvider;
}) {
  const lang = useLang();
  const [editor, setEditor] = useState<Omit<RegionCaptureBoundaryProps, "lang">>();
  useLayoutEffect(() => {
    setEditor(undefined);
    const host = hostRef.current;
    if (host) return watchSessionRegionCapture(session, host, store, provider, regionCaptureSetting(), setEditor);
  }, [session, hostRef, provider]);

  return editor && <div className="session-region-capture" lang={lang}><RegionCaptureBoundary {...editor} lang={lang} /></div>;
}
