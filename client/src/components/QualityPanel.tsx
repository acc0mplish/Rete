import { lazy, Suspense, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BUILD_PROFILE, EXCLUDED_MODULE_IDS } from "virtual:rete-module-routes";
import { api, type QualitySettings } from "../lib/api";
import { COLOR_MODE_MODULE, COLOR_MODE_TIER, colorModeAllowed } from "../lib/color-mode";
import { useT } from "../lib/i18n";
import { codecDiagnostics } from "../lib/codec-diagnostics";
import { ENHANCE_LEVELS } from "../lib/enhance";
import {
  CODEC_LABEL, SESSION_PRESETS, codecHint, matchSessionPreset, presetDesc, presetName,
  sessionPresetSettings, type SessionPresetId,
} from "../lib/presets";
import type { RemoteSession } from "../lib/session";
import { store, useSession, useStore } from "../lib/store";
import { moduleUiRegistration } from "../modules/ui-registry";
import { IconInfo } from "./Icons";
import { Popover } from "./Popover";
import { QualityComparison } from "./QualityComparison";
import { QualityDiagnostics } from "./QualityDiagnostics";
import { FrameRateSummary, type FrameRateSource } from "./FrameRateSummary";
import "./qualityPresets.css";

type PresetPreview = {
  id: SessionPresetId;
  session: RemoteSession;
  connection: number;
  settings: QualitySettings;
  requestedCodec: RemoteSession["qualityEvidence"]["requestedCodec"];
};

function commitBitrate(s: RemoteSession, connection: number | null, bitrateKbps: number) {
  const { view, sessions } = store.get();
  if (connection !== null && s.qualityConnection === connection && view === s.id && sessions.includes(s)) {
    s.updateSettings({ ...s.settings, bitrateKbps });
  }
}

function frameRateSource(s: RemoteSession): FrameRateSource {
  return {
    subscribe: (listener) => {
      const off = s.subscribe(listener);
      return () => void off();
    },
    read: () => {
      const evidence = s.qualityEvidence;
      const stats = s.stats;
      const surface = JSON.stringify([
        s.mode,
        s.appWindow?.id,
        s.shown.map((index) => [index, s.displays[index]?.index, s.displays[index]?.name, s.isPopped(index)]),
      ]);
      return {
        connection: s.qualityConnection,
        surface,
        target: s.settings.fps,
        evidence: {
          requestedFps: evidence.requestedFps,
          // The first stats tick can carry an initialized zero before any video arrives.
          receivedFps: evidence.receivedFps === 0 && (!stats.width || !stats.height) ? null : evidence.receivedFps,
          presentedFps: evidence.presentedFps,
          videoMode: s.appState === "minimized" ? "paused" : evidence.videoMode,
        },
        stats,
        encoder: s.encoder?.codec === evidence.encoderCodec ? s.encoder : null,
      };
    },
  };
}

const ViewFilterControls = import.meta.env.VITE_RETE_VIEW_FILTER === "1"
  ? lazy(() => import("./ViewFilter"))
  : null;

const ColorModeStatus = import.meta.env.VITE_RETE_COLOR_MODE === "1" &&
  import.meta.env.VITE_RETE_COLOR_MODE_POLICY === "allow"
  ? lazy(() => import("./ColorModeStatus"))
  : null;

function showColorMode(s: RemoteSession): boolean {
  const owners = [api.kind === "web" ? "console.web" : "core.ui-shell", "core.controller"] as const;
  const excluded: readonly string[] = EXCLUDED_MODULE_IDS;
  return colorModeAllowed({
    feature: import.meta.env.VITE_RETE_COLOR_MODE,
    policy: import.meta.env.VITE_RETE_COLOR_MODE_POLICY,
    profile: BUILD_PROFILE,
    ownersEnabled: !excluded.includes(COLOR_MODE_MODULE) && owners.every((id) =>
      !EXCLUDED_MODULE_IDS.includes(id) && moduleUiRegistration(id)?.manifest.defaultEnabled === true),
    runtimeEligible: s.mode === "desktop" || s.mode === "viewOnly",
    tier: COLOR_MODE_TIER,
  });
}

const FPS = [15, 24, 30, 60, 90, 120];
/** 没有 label 的是"原始分辨率"（文字随界面语言） */
const RES: { v: number; label?: string }[] = [
  { v: 720, label: "720p" },
  { v: 1080, label: "1080p" },
  { v: 1440, label: "1440p" },
  { v: 2160, label: "4K" },
  { v: 0 },
];

// 码率滑块使用对数刻度：0.5 ~ 100 Mbps（与协议里 QualitySettings 的上限 100_000 kbps 一致）
const MIN_KBPS = 500;
const MAX_KBPS = 100000;
const toSlider = (kbps: number) => (Math.log(kbps / MIN_KBPS) / Math.log(MAX_KBPS / MIN_KBPS)) * 100;
const fromSlider = (v: number) => {
  const k = MIN_KBPS * Math.pow(MAX_KBPS / MIN_KBPS, v / 100);
  return k >= 10000 ? Math.round(k / 1000) * 1000 : Math.round(k / 100) * 100;
};
export const fmtKbps = (k: number) =>
  k >= 1000 ? `${(k / 1000).toFixed(k >= 10000 ? 0 : 1)} Mbps` : `${Math.round(k)} kbps`;

/**
 * 左边一列的名称。有说明的带一个 ⓘ，鼠标停在名称上显示说明：说明文字不再平铺在面板里，窗口矮时也放得下。
 * `htmlFor`：点名称就切换右边的开关
 */
function Label({ text, hint, htmlFor }: { text: string; hint?: string; htmlFor?: string }) {
  return (
    <label className="qp-label" title={hint} htmlFor={htmlFor}>
      {text}
      {hint && <IconInfo size={12} />}
    </label>
  );
}

/**
 * 画质面板：预设一行，下面是发给对方的各项设置（左名称 / 右控件，一项一行），最后是只影响本机显示的画面增强
 * （光标怎么显示在工具栏的鼠标菜单里，见 SessionView）。
 * 标题与底部的编码器信息固定，中间放不下时滚动（高度上限见 Popover 的 --pop-max-h）
 */
export function QualityPanel({ s, onClose }: { s: RemoteSession; onClose: () => void }) {
  const t = useT();
  useSession(s);
  const rateSource = useMemo(() => frameRateSource(s), [s]);
  const decoders = useStore((st) => s.nativeAvailable ? st.decoders : st.webDecoders);
  const hasColorDecoder = useStore((st) => st.webDecoders.includes("av1High"));
  const enhance = useStore((st) => st.enhance);
  const [draftKbps, setDraftKbps] = useState<number | null>(null);
  const [selection, setSelection] = useState<PresetPreview | null>(null);
  const pendingBitrate = useRef<{ timer: number; kbps: number } | null>(null);
  const adaptiveId = useId();
  const cur = s.settings;
  const connection = s.qualityConnection;
  const evidence = s.qualityEvidence;
  const ColorStatus = ColorModeStatus && showColorMode(s) ? ColorModeStatus : null;
  const colorEvidence = { ...evidence, selectedCodec: cur.codec, connection, hasDecoder: hasColorDecoder };
  const { requestedCodec } = evidence;
  const preset = matchSessionPreset(cur);
  const original = connection === null ? null : s.qualityBeforePreset;
  const selected = selection?.session === s && selection.connection === connection && selection.settings === cur
    && selection.requestedCodec === requestedCodec
    ? selection
    : null;
  const preview = selected && sessionPresetSettings(selected.id, cur.codec);

  useLayoutEffect(() => {
    setSelection(null);
  }, [s, connection, cur, requestedCodec]);

  // A codec can switch away and back before React commits the next render.
  const invalidated = useRef<PresetPreview | null>(null);
  useLayoutEffect(() => {
    if (!selected) return;
    const off = s.subscribe(() => {
      if (s.qualityEvidence.requestedCodec !== selected.requestedCodec) {
        invalidated.current = selected;
        setSelection(null);
      }
    });
    return () => void off();
  }, [s, selected]);

  useLayoutEffect(() => {
    setDraftKbps(null);
    return () => {
      const pending = pendingBitrate.current;
      if (!pending) return;
      pendingBitrate.current = null;
      window.clearTimeout(pending.timer);
      commitBitrate(s, connection, pending.kbps);
    };
  }, [s, connection]);

  const apply = (patch: Partial<QualitySettings>) => {
    setSelection(null);
    const next = { ...s.settings, ...patch };
    if (patch.codec !== undefined) s.updateSettings(next, "codec");
    else s.updateSettings(next);
  };
  const applyPreset = () => {
    if (!selected || !preview) return;
    setSelection(null);
    if (invalidated.current === selected || pendingBitrate.current || s.qualityConnection !== selected.connection
      || s.settings !== selected.settings || selected.id === matchSessionPreset(s.settings)
      || s.qualityEvidence.requestedCodec !== selected.requestedCodec) return;
    s.applyQualityPreset(preview);
  };
  const restorePreset = () => {
    if (connection === null || s.qualityConnection !== connection || pendingBitrate.current) return;
    setSelection(null);
    s.restoreQualityPreset();
  };
  // 面板内用短名称；工具栏仍显示完整编码格式。
  const codecNames = { ...CODEC_LABEL, h265: "H.265", av1High: ColorStatus ? CODEC_LABEL.av1High : t("quality.trueColor") };
  const encoder = s.encoder?.codec === evidence.encoderCodec ? s.encoder : null;
  const activeCodec = ColorStatus ? cur.codec : encoder?.codec ?? cur.codec;
  const encoderLine =
    encoder &&
    t("quality.encoder", {
      name: encoder.name,
      kind: encoder.hardware ? t("quality.hardware") : t("quality.software"),
      size: `${encoder.width}×${encoder.height}`,
    });

  return (
    <Popover className="quality-panel" onClose={onClose}>
      <div className="qp-head pop-title">{t("quality.title")}</div>

      <div className="qp-body">
        <div className="segmented wrap qp-presets" role="group" aria-label={t("quality.preset")}>
          {SESSION_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              data-testid={`quality-preset-${p.id}`}
              className={preset === p.id ? "active" : ""}
              data-preview={selected?.id === p.id}
              aria-pressed={selected?.id === p.id}
              aria-current={preset === p.id ? "true" : undefined}
              disabled={connection === null || draftKbps !== null}
              title={presetDesc(p.id)}
              onClick={() => {
                if (connection !== null && s.qualityConnection === connection && s.settings === cur
                  && !pendingBitrate.current && s.qualityEvidence.requestedCodec === requestedCodec) {
                  setSelection({ id: p.id, session: s, connection, settings: cur, requestedCodec });
                } else {
                  setSelection(null);
                }
              }}
            >
              {presetName(p.id)}
            </button>
          ))}
          <button className={preset === null ? "active" : ""} disabled>
            {t("quality.custom")}
          </button>
        </div>

        {(selected || original) && (
          <div className="qp-preset-controls">
            {selected && <p>{t("quality.presetNotice")}</p>}
            <div className="qp-preset-actions">
              {selected && (
                <>
                  <button type="button" data-testid="quality-preset-apply"
                    disabled={selected.id === preset || draftKbps !== null} onClick={applyPreset}>
                    {t("quality.presetApply")}
                  </button>
                  <button type="button" data-testid="quality-preset-cancel" onClick={() => setSelection(null)}>
                    {t("quality.presetCancel")}
                  </button>
                </>
              )}
              {original && (
                <button type="button" data-testid="quality-preset-restore"
                  disabled={draftKbps !== null} onClick={restorePreset}>
                  {t("quality.presetRestore")}
                </button>
              )}
            </div>
          </div>
        )}

        {(preview || original) && (
          <QualityComparison current={cur} preview={preview} original={original} evidence={evidence} kbps={s.stats.kbps} />
        )}

        <div className="qp-grid">
          <Label text={t("quality.resolution")} />
          <div className="segmented">
            {RES.map((r) => (
              <button key={r.v} className={cur.maxShort === r.v ? "active" : ""} onClick={() => apply({ maxShort: r.v })}>
                {r.label ?? t("quality.native")}
              </button>
            ))}
          </div>

          <Label text={t("quality.fps")} />
          <div className="segmented">
            {FPS.map((f) => (
              <button key={f} className={cur.fps === f ? "active" : ""} onClick={() => apply({ fps: f })}>
                {f}
              </button>
            ))}
          </div>

          <Label text={t("quality.bitrate")} hint={`0.5 ~ 100 Mbps · ${t("quality.idleHint")}`} />
          <div className="qp-bitrate">
            <input
              type="range"
              min={0}
              max={100}
              step={0.5}
              value={toSlider(draftKbps ?? cur.bitrateKbps)}
              disabled={connection === null}
              aria-label={t("quality.bitrate")}
              onChange={(e) => {
                if (connection === null || s.qualityConnection !== connection) return;
                const kbps = fromSlider(Number(e.target.value));
                setSelection(null);
                setDraftKbps(kbps);
                window.clearTimeout(pendingBitrate.current?.timer);
                const timer = window.setTimeout(() => {
                  if (pendingBitrate.current?.timer !== timer) return;
                  pendingBitrate.current = null;
                  setDraftKbps(null);
                  commitBitrate(s, connection, kbps);
                }, 250);
                pendingBitrate.current = { timer, kbps };
              }}
            />
            <span className="qp-value">{fmtKbps(draftKbps ?? cur.bitrateKbps)}</span>
          </div>

          <Label text={t("quality.adaptive")} hint={t("quality.adaptiveHint")} htmlFor={adaptiveId} />
          <input
            id={adaptiveId}
            type="checkbox"
            className="switch"
            checked={cur.adaptive}
            onChange={(e) => apply({ adaptive: e.target.checked })}
          />

          <Label text={t("quality.codec")} />
          <div className="segmented wrap" role="group" aria-label={t("quality.codec")}>
            {codecDiagnostics(decoders, evidence.hostCodecs).map(({ codec: c, local, remote, selectable }) => {
              const restrictions: string[] = [];
              if (!local) restrictions.push(t("quality.noDecoder"));
              if (remote === false) restrictions.push(t("quality.noEncoder"));
              if (remote === null && !selectable) {
                restrictions.push(t("quality.diagnostics.hostUnreported"));
              }
              const hint = selectable ? codecHint(c) : restrictions.join(" · ");
              return (
                <button
                  key={c}
                  type="button"
                  className={activeCodec === c ? "active" : ""}
                  aria-pressed={activeCodec === c}
                  aria-description={hint}
                  disabled={!selectable}
                  onClick={() => apply({ codec: c })}
                  title={`${CODEC_LABEL[c]} · ${hint}`}
                >
                  {codecNames[c]}
                </button>
              );
            })}
          </div>

          {/* 本机显示的偏好，不发给对方；所有连接通用（见 store.ts） */}
          <div className="qp-section">{t("quality.local")}</div>
          <Label text={t("quality.enhance")} hint={t("quality.enhance.hint")} />
          <div className="segmented">
            {ENHANCE_LEVELS.map((l) => (
              <button key={l} className={enhance === l ? "active" : ""} onClick={() => store.setEnhance(l)}>
                {t(`quality.enhance.${l}`)}
              </button>
            ))}
          </div>
          {ViewFilterControls && <Suspense fallback={null}><ViewFilterControls s={s} /></Suspense>}
        </div>

        {ColorStatus && <Suspense fallback={null}><ColorStatus evidence={colorEvidence} /></Suspense>}
        <QualityDiagnostics settings={cur} evidence={evidence} decoders={decoders}
          colorStatus={ColorStatus ? (
            <Suspense fallback={null}><ColorStatus evidence={colorEvidence} detailed /></Suspense>
          ) : undefined} />
        <FrameRateSummary source={rateSource} />
      </div>

      {encoderLine && (
        <div className="qp-foot" title={encoderLine}>
          {encoderLine}
        </div>
      )}
    </Popover>
  );
}
