// Redesigned appearance preferences: UI density and motion.
// Values live in localStorage, are validated on read, and are applied to <html> immediately and at startup.
import { useId, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { useLang, type Lang } from "../lib/i18n";
import "./appearanceControls.css";

export type UiDensity = "compact" | "normal" | "relaxed";
export type MotionPreference = "system" | "reduced";

export const DENSITY_KEY = "rete.density";
export const MOTION_KEY = "rete.motion";
export const DENSITIES: readonly UiDensity[] = ["compact", "normal", "relaxed"];
export const MOTION_PREFERENCES: readonly MotionPreference[] = ["system", "reduced"];
export const DEFAULT_DENSITY: UiDensity = "normal";
export const DEFAULT_MOTION: MotionPreference = "system";
export const REDESIGN_APPEARANCE_ENABLED = import.meta.env.VITE_RETE_REDESIGN === "1";

interface AppearanceState {
  density: UiDensity;
  motion: MotionPreference;
}

const isDensity = (value: unknown): value is UiDensity =>
  value === "compact" || value === "normal" || value === "relaxed";
const isMotion = (value: unknown): value is MotionPreference => value === "system" || value === "reduced";

let snapshot: AppearanceState = { density: DEFAULT_DENSITY, motion: DEFAULT_MOTION };
const listeners = new Set<() => void>();

function readStored(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function persist(state: AppearanceState): boolean {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return false;
    storage.setItem(DENSITY_KEY, state.density);
    storage.setItem(MOTION_KEY, state.motion);
    return storage.getItem(DENSITY_KEY) === state.density && storage.getItem(MOTION_KEY) === state.motion;
  } catch {
    return false;
  }
}

function load(): AppearanceState {
  const density = readStored(DENSITY_KEY);
  const motion = readStored(MOTION_KEY);
  return {
    density: isDensity(density) ? density : DEFAULT_DENSITY,
    motion: isMotion(motion) ? motion : DEFAULT_MOTION,
  };
}

function applyAppearance(state: AppearanceState) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.density = state.density;
  root.dataset.motion = state.motion;
}

function initializeAppearance() {
  snapshot = load();
  applyAppearance(snapshot);
}

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): AppearanceState {
  return snapshot;
}

function updateAppearance(patch: Partial<AppearanceState>): boolean {
  const next = { ...snapshot, ...patch };
  snapshot = next;
  applyAppearance(next);
  notify();
  return persist(next);
}

// Module-level startup application; DOM and storage access are guarded for SSR.
if (REDESIGN_APPEARANCE_ENABLED) initializeAppearance();

type CopyKey =
  | "density"
  | "densityHint"
  | "compact"
  | "normal"
  | "relaxed"
  | "motion"
  | "motionHint"
  | "system"
  | "reduced"
  | "resetTitle"
  | "resetHint"
  | "reset"
  | "saveFailed";

const COPY: Record<Lang, Record<CopyKey, string>> = {
  en: {
    density: "Interface density",
    densityHint: "Adjust spacing in the redesigned home and title bar.",
    compact: "Compact",
    normal: "Normal",
    relaxed: "Relaxed",
    motion: "Motion",
    motionHint: "Reduce animations in the redesigned home and title bar.",
    system: "System",
    reduced: "Reduced",
    resetTitle: "Reset appearance",
    resetHint: "Return density and motion to their defaults.",
    reset: "Reset",
    saveFailed: "Could not save appearance settings. Changes apply until you close the app.",
  },
  ko: {
    density: "화면 밀도",
    densityHint: "새 디자인 홈과 제목 표시줄의 간격을 조정합니다.",
    compact: "촘촘하게",
    normal: "보통",
    relaxed: "여유롭게",
    motion: "애니메이션",
    motionHint: "새 디자인 홈과 제목 표시줄의 애니메이션을 줄입니다.",
    system: "시스템 설정",
    reduced: "줄이기",
    resetTitle: "화면 설정 초기화",
    resetHint: "화면 밀도와 애니메이션을 기본값으로 되돌립니다.",
    reset: "초기화",
    saveFailed: "화면 설정을 저장하지 못했습니다. 앱을 닫을 때까지는 변경 사항이 적용됩니다.",
  },
};

const DENSITY_LABEL: Record<UiDensity, CopyKey> = { compact: "compact", normal: "normal", relaxed: "relaxed" };
const MOTION_LABEL: Record<MotionPreference, CopyKey> = { system: "system", reduced: "reduced" };

function Segmented<T extends string>({
  value,
  options,
  optionLabel,
  onChange,
  labelledBy,
  describedBy,
}: {
  value: T;
  options: readonly T[];
  optionLabel: (value: T) => string;
  onChange: (value: T) => void;
  labelledBy: string;
  describedBy: string;
}) {
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const focusAt = (index: number) => {
    const option = options[index];
    if (option === undefined) return;
    onChange(option);
    buttons.current[index]?.focus();
  };
  return (
    <div className="segmented wrap" role="radiogroup" aria-labelledby={labelledBy} aria-describedby={describedBy}>
      {options.map((option, index) => {
        const checked = value === option;
        return (
          <button
            key={option}
            ref={(element) => {
              buttons.current[index] = element;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            className={checked ? "active" : ""}
            onClick={() => onChange(option)}
            onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
              let next = -1;
              if (event.key === "ArrowRight" || event.key === "ArrowDown") next = (index + 1) % options.length;
              else if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = (index - 1 + options.length) % options.length;
              else if (event.key === "Home") next = 0;
              else if (event.key === "End") next = options.length - 1;
              if (next < 0) return;
              event.preventDefault();
              focusAt(next);
            }}
          >
            {optionLabel(option)}
          </button>
        );
      })}
    </div>
  );
}

export function AppearanceControls() {
  const lang = useLang();
  const copy = COPY[lang];
  const appearance = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [saveFailed, setSaveFailed] = useState(false);
  const id = useId();
  const densityLabelId = `${id}-density`;
  const densityHintId = `${id}-density-hint`;
  const motionLabelId = `${id}-motion`;
  const motionHintId = `${id}-motion-hint`;
  const commit = (patch: Partial<AppearanceState>) => {
    setSaveFailed(!updateAppearance(patch));
  };
  return (
    <>
      <div className="row">
        <div className="row-text">
          <div className="row-title" id={densityLabelId}>{copy.density}</div>
          <div className="row-desc" id={densityHintId}>{copy.densityHint}</div>
        </div>
        <div className="row-control">
          <Segmented
            value={appearance.density}
            options={DENSITIES}
            optionLabel={(option) => copy[DENSITY_LABEL[option]]}
            labelledBy={densityLabelId}
            describedBy={densityHintId}
            onChange={(density) => commit({ density })}
          />
        </div>
      </div>
      <div className="row">
        <div className="row-text">
          <div className="row-title" id={motionLabelId}>{copy.motion}</div>
          <div className="row-desc" id={motionHintId}>{copy.motionHint}</div>
        </div>
        <div className="row-control">
          <Segmented
            value={appearance.motion}
            options={MOTION_PREFERENCES}
            optionLabel={(option) => copy[MOTION_LABEL[option]]}
            labelledBy={motionLabelId}
            describedBy={motionHintId}
            onChange={(motion) => commit({ motion })}
          />
        </div>
      </div>
      <div className="row">
        <div className="row-text">
          <div className="row-title">{copy.resetTitle}</div>
          <div className="row-desc">{copy.resetHint}</div>
        </div>
        <div className="row-control">
          <button
            type="button"
            className="ghost-btn small"
            onClick={() => commit({ density: DEFAULT_DENSITY, motion: DEFAULT_MOTION })}
          >
            {copy.reset}
          </button>
        </div>
      </div>
      {saveFailed && (
        <div className="row">
          <div className="row-text">
            <div className="field-error" role="alert">{copy.saveFailed}</div>
          </div>
        </div>
      )}
    </>
  );
}
