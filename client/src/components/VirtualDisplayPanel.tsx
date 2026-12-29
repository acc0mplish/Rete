import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { watchLocalScreen } from "../lib/local-screen";
import type { ExtensionPosition, VirtualDisplaySettings, VirtualLayoutStatus, VirtualMonitor } from "../lib/api";
import { extensionResolution, resolutionPresets, screenResolution, validVirtualLayout } from "../lib/connection-form";
import { t, useLang } from "../lib/i18n";
import type { RemoteSession } from "../lib/session";
import { GlassSelect } from "./LiquidGlass";
import { ExtensionPositionPicker } from "../modules/lazy";
import { ViewerFitControls, ViewerFitSupportNote } from "./ViewerFitControls";
import { VirtualLayoutReview } from "./VirtualLayoutReview";
import { toolbarModuleEnabled } from "./toolbarModules";

const layoutConflictMessage = {
  en: "The reported display layout changed, so the saved layout was not applied automatically. Review the current screens before applying a layout manually.",
  ko: "보고된 화면 배치가 변경되어 저장된 배치를 자동으로 적용하지 않았습니다. 수동으로 적용하기 전에 현재 화면 구성을 확인하세요.",
};

export function VirtualDisplaySupportNote({ s }: { s: RemoteSession }) {
  const lang = useLang();
  if (s.hostPlatform !== "windows" || s.state !== "live" || s.mode !== "desktop"
    || s.virtualDisplay || s.virtualLayout || !toolbarModuleEnabled("display.virtual")) return null;
  return <ViewerFitSupportNote lang={lang} />;
}

function draft(settings: VirtualDisplaySettings, position: ExtensionPosition = "right") {
  return { width: String(settings.width), height: String(settings.height), scale: settings.scale, position };
}

function layoutHint(state: VirtualLayoutStatus["state"]) {
  switch (state) {
    case "deferred": return t("virtual.layoutDeferred");
    case "failed": return t("virtual.layoutFailed");
    case "prepared":
    case "ready": return t("virtual.layoutHint");
    default: return t(`virtual.${state}`);
  }
}

type LayoutReview = Readonly<{
  requestId: number;
  session: RemoteSession;
  sid: number;
  status: RemoteSession["virtualDisplay"];
  layout: RemoteSession["virtualLayout"];
  action: "apply" | "clear";
  invoke: () => void;
}>;

function canReviewLayout(s: RemoteSession) {
  return s.virtualLayoutConflict && s.sid !== null && s.state === "live" && s.mode === "desktop"
    && s.virtualDisplay?.state !== "shared" && s.virtualDisplay?.state !== "applying"
    && s.virtualLayout?.state !== "shared" && s.virtualLayout?.state !== "applying";
}

function reviewIsCurrent(review: LayoutReview, s: RemoteSession) {
  return review.session === s && review.sid === s.sid && review.status === s.virtualDisplay
    && review.layout === s.virtualLayout && canReviewLayout(s);
}

export function VirtualDisplayPanel({ s }: { s: RemoteSession }) {
  const id = useId();
  const lang = useLang();
  const status = s.virtualDisplay;
  const layout = s.virtualLayout;
  const sid = s.sid;
  const [pending, setPending] = useState<LayoutReview | null>(null);
  const pendingRef = useRef<LayoutReview | null>(null);
  const reviewRequestId = useRef(0);
  const cancelReview = useCallback(() => {
    pendingRef.current = null;
    setPending(null);
  }, []);
  useLayoutEffect(() => () => { pendingRef.current = null; }, []);
  useLayoutEffect(() => {
    if (pendingRef.current && !reviewIsCurrent(pendingRef.current, s)) cancelReview();
  });
  const [screen, setScreen] = useState(screenResolution);
  const screenRef = useRef(screen);
  useEffect(() => watchLocalScreen(size => {
    if (screenRef.current.width === size.width && screenRef.current.height === size.height) return;
    screenRef.current = size;
    cancelReview();
    setScreen(size);
  }), [cancelReview]);
  const initial = status?.settings;
  const [mode, setMode] = useState(initial?.follow ? "local" : initial?.width ? "custom" : "host");
  const [single, setSingle] = useState(() => draft({
    width: initial?.width || status?.width || screen.width,
    height: initial?.height || status?.height || screen.height,
    scale: initial?.scale ?? 0, follow: false,
  }));
  const [list, setList] = useState(() => layout?.monitors.map(m => draft(m.settings, m.position)) ?? []);
  const [index, setIndex] = useState(0);
  const [error, setError] = useState<"extension.invalid" | "virtual.limit" | null>(null);
  const widthInput = useRef<HTMLInputElement>(null);
  const manual = list.length > 0;
  const current = list[index] ?? single;
  const { width, height, scale } = current;
  const update = (change: Partial<typeof single>) => {
    cancelReview();
    setError(null);
    if (!manual) setSingle({ ...single, ...change });
    else setList(list.map((d, i) => i === index ? { ...d, ...change } : d));
  };
  const select = (i: number) => {
    cancelReview();
    setIndex(i);
    setError(null);
    requestAnimationFrame(() => widthInput.current?.focus());
  };
  const sizes = resolutionPresets(screen);
  const state = manual || !status ? layout?.state : status.state;
  const busy = !state || state === "applying" || state === "shared" || layout?.state === "shared";
  const actual = manual ? layout?.actual[index] : status;
  const active = !!layout?.monitors.length;
  const requestLayoutChange = (action: LayoutReview["action"], invoke: () => void) => {
    cancelReview();
    if (!s.virtualLayoutConflict) {
      invoke();
      return;
    }
    if (sid === null || s.sid !== sid || s.virtualDisplay !== status || s.virtualLayout !== layout
      || screenRef.current !== screen || !canReviewLayout(s)) return;
    const review: LayoutReview = {
      requestId: ++reviewRequestId.current, session: s, sid, status, layout, action, invoke,
    };
    pendingRef.current = review;
    setPending(review);
  };
  return (
    <form className="virtual-panel" aria-label={t("virtual.title")} onChange={() => setError(null)}
      onSubmit={(event) => {
        event.preventDefault();
        if (busy) return;
        if (manual) {
          const monitors: VirtualMonitor[] = [];
          for (const d of list) {
            const size = extensionResolution({ ...d, local: false }, screen);
            if (!size) {
              select(monitors.length);
              setError("extension.invalid");
              return;
            }
            monitors.push({ position: d.position, settings: { ...size, scale: d.scale, follow: false } });
          }
          if (!validVirtualLayout(monitors)) {
            setError("virtual.limit");
            widthInput.current?.focus();
            return;
          }
          requestLayoutChange("apply", () => s.configureVirtualLayout(monitors));
          return;
        }
        const size = mode === "host" ? { width: 0, height: 0 }
          : extensionResolution({ local: mode === "local", width, height }, screen);
        if (!size) {
          setError("extension.invalid");
          event.currentTarget.querySelector<HTMLElement>(mode === "local" ? "select" : "input")?.focus();
          return;
        }
        const settings = { ...size, scale, follow: mode === "local" };
        requestLayoutChange("apply", () => s.configureVirtualDisplay(settings));
      }}>
      <strong>{t("virtual.title")}</strong>
      {s.virtualLayoutConflict && (
        <div className="field-hint" role="status" data-testid="virtual-layout-conflict">
          {layoutConflictMessage[lang]}
        </div>
      )}
      {layout && <div className="virtual-list">
        {list.map((d, i) => (
          <button type="button" key={i} className={`dd-item${index === i ? " active" : ""}`} aria-pressed={index === i}
            onClick={() => select(i)}>
            <span>{t("virtual.number", { n: i + 1 })} · {t(`extension.${d.position}`)}</span>
            <span>{d.width} × {d.height}</span>
          </button>
        ))}
        <div className="virtual-actions">
          <button type="button" className="ghost-btn small" disabled={busy || list.length >= 4} onClick={() => {
            setList([...list, manual ? draft({ width: 1920, height: 1080, scale: 0, follow: false }) : single]);
            select(list.length);
          }}>{t("virtual.add")}</button>
          {list.length > 1 && <button type="button" className="text-btn" disabled={busy}
            onClick={() => {
              setList(list.filter((_, i) => i !== index));
              select(Math.min(index, list.length - 2));
            }}>{t("virtual.remove", { n: index + 1 })}</button>}
        </div>
      </div>}
      {manual && <ExtensionPositionPicker value={current.position} disabled={busy}
        onChange={(position) => update({ position })} />}
      {!s.extension && (manual || status) && <>
        <label htmlFor={`${id}-size`}>{t("virtual.resolution")}</label>
        <GlassSelect id={`${id}-size`} name="resolution" disabled={busy} value={manual ? "custom" : mode}
          onChange={(e) => {
            const value = e.currentTarget.value;
            const preset = sizes[Number(value)];
            if (preset) update({ width: String(preset.width), height: String(preset.height) });
            if (!manual) {
              if (!preset) cancelReview();
              setMode(preset ? "custom" : value);
            }
          }}>
          {!manual && <option value="host">{t("virtual.primary")}</option>}
          {!manual && <option value="local">{t("virtual.follow")} · {screen.width} × {screen.height}</option>}
          <option value="custom">{t("extension.custom")}</option>
          <optgroup label={t("extension.presets")}>
            {sizes.map((p, i) => <option key={i} value={i}>{p.width} × {p.height}</option>)}
          </optgroup>
        </GlassSelect>
        {(manual || mode === "custom") && <div className="virtual-size">
          {(["width", "height"] as const).map((axis) => (
            <div key={axis}>
              <label htmlFor={`${id}-${axis}`}>{t(`extension.${axis}`)}</label>
              <input type="number" className="text-input" min={320} max={8192} inputMode="numeric"
                ref={axis === "width" ? widthInput : undefined}
                required id={`${id}-${axis}`} name={axis} disabled={busy} aria-invalid={!!error}
                aria-describedby={error ? `${id}-error` : undefined}
                value={axis === "width" ? width : height}
                onChange={(e) => update({ [axis]: e.currentTarget.value })} />
            </div>
          ))}
        </div>}
        {error && <span role="alert" className="field-error" id={`${id}-error`}>{t(error)}</span>}
      </>}
      {(manual || status) && <>
        <label htmlFor={`${id}-scale`}>{t("virtual.scale")}</label>
        <GlassSelect id={`${id}-scale`} name="scale" disabled={busy} value={scale}
          onChange={(e) => update({ scale: Number(e.currentTarget.value) })}>
          <option value={0}>{t("virtual.primary")}</option>
          <option value={1}>{t("virtual.recommended")}</option>
          {[100, 125, 150, 175, 200].map((n) => <option value={n} key={n}>{n}%</option>)}
        </GlassSelect>
      </>}
      <div className="field-hint" role="status">
        {actual && actual.width > 0 && <div>{actual.width} × {actual.height}{actual.scale ? ` · ${actual.scale}%` : ""}</div>}
        {status && !manual ? t(`virtual.${status.state}`) : state && layoutHint(state)}
      </div>
      <div className="virtual-actions">
        {manual && <button type="button" className="text-btn" disabled={busy} onClick={() => {
          if (active) requestLayoutChange("clear", () => s.configureVirtualLayout([]));
          else { cancelReview(); setList([]); setIndex(0); setError(null); }
        }}>{t(active ? "virtual.clear" : "connect.cancel")}</button>}
        {(manual || status) && <button type="submit" className="primary-btn" disabled={busy}>
          {t(manual ? "virtual.applyLayout" : "virtual.apply")}
        </button>}
      </div>
      {pending && reviewIsCurrent(pending, s) && (
        <VirtualLayoutReview key={pending.requestId} lang={lang} action={pending.action}
          onConfirm={() => {
            if (pendingRef.current !== pending) return;
            cancelReview();
            if (reviewIsCurrent(pending, s)) pending.invoke();
          }}
          onCancel={() => {
            if (pendingRef.current === pending) cancelReview();
          }} />
      )}
      {(status || layout) && <ViewerFitControls s={s} lang={lang} />}
    </form>
  );
}
