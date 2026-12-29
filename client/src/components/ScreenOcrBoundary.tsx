import { lazy, Suspense, useLayoutEffect, useRef, useState } from "react";
import type { CaptureCapability } from "../lib/capture-access";
import { observeOcrCapability } from "../lib/ocr-policy";
import type { OcrProfileSource } from "../lib/ocr-profile";
import type { OcrOptions } from "../lib/screen-ocr";

type Props = OcrOptions & { lang: "en" | "ko"; profile?: OcrProfileSource };
type Mount = { capability: CaptureCapability; generation: number };

const ScreenOcr = import.meta.env.VITE_RETE_SCREEN_OCR === "1"
  ? lazy(() => import("./ScreenOcr"))
  : null;

export default function ScreenOcrBoundary({ profile, ...props }: Props) {
  const { capability, recognizer } = props;
  const generation = useRef(0);
  const [mount, setMount] = useState<Mount>();
  useLayoutEffect(() => {
    setMount(undefined);
    if (!ScreenOcr || !profile || !capability || !recognizer) return;
    let mounted = true;
    const stop = observeOcrCapability(capability, profile, approved => {
      if (mounted) setMount(approved ? { capability: approved, generation: ++generation.current } : undefined);
    });
    return () => {
      mounted = false;
      stop?.();
    };
  }, [profile, capability, recognizer]);

  return mount && ScreenOcr ? (
    <Suspense fallback={null}>
      <ScreenOcr key={mount.generation} {...props} capability={mount.capability} />
    </Suspense>
  ) : null;
}
