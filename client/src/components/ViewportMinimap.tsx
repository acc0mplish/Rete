import { useEffect, useId, useMemo, useState, type PointerEvent, type RefObject } from "react";
import { useLang, type Lang } from "../lib/i18n";
import { guardMinimapKeyDown, minimapAxis, minimapKey, minimapPointer, viewportRange } from "../lib/minimap";
import type { MinimapFrameCapability } from "../lib/minimap-frame";
import { createMinimapApproval, type MinimapApproval } from "../lib/minimap-approval";
import MinimapFrame from "./MinimapFrame";
import "./viewportMinimap.css";

const copy = {
  en: {
    label: "Viewport minimap",
    help: "Click or drag to move the view. Use arrow keys to pan, Home for the top left, or End for the bottom right.",
  },
  ko: {
    label: "뷰포트 미니맵",
    help: "클릭하거나 끌어서 화면을 이동합니다. 방향키로 이동하고 Home은 왼쪽 위, End는 오른쪽 아래로 이동합니다.",
  },
} satisfies Record<Lang, { label: string; help: string }>;

// The attached screen provides layout bounds only. Scroll extents come from the host.
function measure(host: HTMLDivElement, screen: HTMLDivElement) {
  if (screen.parentElement !== host || !screen.offsetWidth || !screen.offsetHeight) return null;
  const x = minimapAxis(host.scrollLeft, host.clientWidth, host.scrollWidth);
  const y = minimapAxis(host.scrollTop, host.clientHeight, host.scrollHeight);
  return x && y ? { x, y, width: screen.offsetWidth, height: screen.offsetHeight } : null;
}

export default function ViewportMinimap({ hostRef, screen, frame, approval }: {
  hostRef: RefObject<HTMLDivElement | null>;
  screen: HTMLDivElement;
  frame?: { sessionId: string; capability: MinimapFrameCapability };
  approval?: MinimapApproval;
}) {
  const messages = copy[useLang()];
  const helpId = useId();
  const [geometry, setGeometry] = useState<ReturnType<typeof measure>>(null);
  const captureFrame = useMemo(() => {
    if (!approval) return undefined;
    const capability = createMinimapApproval(approval, screen);
    return capability ? { sessionId: approval.sessionId, capability } : undefined;
  }, [approval?.capability, approval?.sessionId, approval?.surfaceId, screen]);
  const minimapFrame = frame ?? captureFrame;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const sync = () => setGeometry(measure(host, screen));
    const observer = new ResizeObserver(sync);
    observer.observe(host);
    observer.observe(screen);
    host.addEventListener("scroll", sync, { passive: true });
    sync();
    return () => {
      host.removeEventListener("scroll", sync);
      observer.disconnect();
    };
  }, [hostRef, screen]);

  if (!geometry) return null;
  const { x, y, width, height } = geometry;
  const horizontal = viewportRange(x);
  const vertical = viewportRange(y);
  const read = () => {
    const host = hostRef.current;
    const current = host && measure(host, screen);
    return host && current ? { host, ...current } : null;
  };

  const move = (event: PointerEvent<HTMLDivElement>) => {
    const current = read();
    if (!current) return;
    const rect = event.currentTarget.getBoundingClientRect();
    current.host.scrollTo({
      left: minimapPointer(current.x, event.clientX - rect.left, rect.width),
      top: minimapPointer(current.y, event.clientY - rect.top, rect.height),
      behavior: "instant",
    });
  };

  return (
    <div className="rete-viewport-minimap" style={{ width: Math.max(44, Math.min(144, 88 * width / height)) }}>
      <span className="rete-viewport-minimap-label" aria-hidden="true">{messages.label}</span>
      <span id={helpId} hidden>{messages.help}</span>
      <div
        className="rete-viewport-minimap-map"
        role="group"
        tabIndex={0}
        aria-label={messages.label}
        aria-describedby={helpId}
        style={{ height: Math.max(44, Math.min(88, 144 * height / width)) }}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture(event.pointerId);
          move(event);
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) move(event);
        }}
        onPointerUp={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) move(event);
        }}
        onKeyDown={(event) => {
          if (!guardMinimapKeyDown(event)) return;
          const current = read();
          const destination = current && minimapKey(current.x, current.y, event.key);
          if (!current || !destination) return;
          event.preventDefault();
          current.host.scrollTo({ ...destination, behavior: "instant" });
        }}
        onKeyUp={(event) => event.stopPropagation()}
      >
        {minimapFrame && <MinimapFrame hostRef={hostRef} screen={screen} {...minimapFrame} />}
        <span
          className="rete-viewport-minimap-window"
          aria-hidden="true"
          style={{
            left: `${horizontal.start * 100}%`,
            top: `${vertical.start * 100}%`,
            width: `${horizontal.size * 100}%`,
            height: `${vertical.size * 100}%`,
          }}
        />
      </div>
    </div>
  );
}
