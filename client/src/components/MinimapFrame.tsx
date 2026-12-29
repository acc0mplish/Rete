import { useLayoutEffect, useRef, type RefObject } from "react";
import { mountMinimapFrame, type MinimapFrameCapability } from "../lib/minimap-frame";

export default function MinimapFrame({ capability, hostRef, screen, sessionId }: {
  capability: MinimapFrameCapability;
  hostRef: RefObject<HTMLDivElement | null>;
  screen: HTMLDivElement;
  sessionId: string;
}) {
  const targetRef = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const host = hostRef.current;
    const target = targetRef.current;
    if (host && target) return mountMinimapFrame(target, host, screen, sessionId, capability);
  }, [capability, hostRef, screen, sessionId]);

  return <canvas ref={targetRef} className="rete-viewport-minimap-frame" aria-hidden="true" hidden width={0} height={0} />;
}
