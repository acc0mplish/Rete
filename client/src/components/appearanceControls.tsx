// Redesigned appearance preferences: visual style, UI density, and motion.
// Edits preview live; Apply persists all values as one versioned localStorage record, Cancel reverts.
import { useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { useLang, type Lang } from "../lib/i18n";
import { AppearancePicker } from "./AppearancePicker";
import {
  applyOptions,
  defaultOptions,
  normalizeOptions,
  optionValues,
  type AppearanceOptions,
} from "./appearanceOptions";
import "./appearanceControls.css";

export type UiDensity = "compact" | "normal" | "relaxed";
export type MotionPreference = "system" | "reduced";

// Legacy per-value keys, read only when the unified record is absent.
export const DENSITY_KEY = "rete.density";
export const MOTION_KEY = "rete.motion";
// Unified versioned record.
export const APPEARANCE_KEY = "rete.ui.appearance.v1";
export const APPEARANCE_VERSION = 1;
export const DENSITIES: readonly UiDensity[] = ["compact", "normal", "relaxed"];
export const MOTION_PREFERENCES: readonly MotionPreference[] = ["system", "reduced"];
export const DEFAULT_DENSITY: UiDensity = "normal";
export const DEFAULT_MOTION: MotionPreference = "system";
export const REDESIGN_APPEARANCE_ENABLED = import.meta.env.VITE_RETE_REDESIGN === "1";

type AppearanceState = {
  density: UiDensity;
  motion: MotionPreference;
} & AppearanceOptions;

type StoredAppearanceRecord = {
  version: typeof APPEARANCE_VERSION;
  density: UiDensity;
  motion: MotionPreference;
} & AppearanceOptions;

const isDensity = (value: unknown): value is UiDensity =>
  value === "compact" || value === "normal" || value === "relaxed";
const isMotion = (value: unknown): value is MotionPreference => value === "system" || value === "reduced";

const OPTION_FIELDS = Object.keys(optionValues) as Array<keyof AppearanceOptions>;

function defaultAppearance(): AppearanceState {
  return { density: DEFAULT_DENSITY, motion: DEFAULT_MOTION, ...defaultOptions };
}

function sameOptions(a: AppearanceOptions, b: AppearanceOptions): boolean {
  return OPTION_FIELDS.every((field) => a[field] === b[field]);
}

let snapshot: AppearanceState = defaultAppearance();
const listeners = new Set<() => void>();

function readStored(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function parseRecord(raw: string | null): AppearanceState | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (record.version !== APPEARANCE_VERSION) return null;
    if (!isDensity(record.density) || !isMotion(record.motion)) return null;
    return { density: record.density, motion: record.motion, ...normalizeOptions(record) };
  } catch {
    return null;
  }
}

function persist(state: AppearanceState): boolean {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return false;
    const { density, motion, ...options } = state;
    const record: StoredAppearanceRecord = {
      version: APPEARANCE_VERSION,
      density,
      motion,
      ...options,
    };
    storage.setItem(APPEARANCE_KEY, JSON.stringify(record));
    const stored = parseRecord(storage.getItem(APPEARANCE_KEY));
    return (
      stored !== null &&
      stored.density === state.density &&
      stored.motion === state.motion &&
      sameOptions(stored, state)
    );
  } catch {
    return false;
  }
}

function load(): AppearanceState {
  const raw = readStored(APPEARANCE_KEY);
  if (raw !== null) {
    // A present unified record is authoritative; invalid content falls back to defaults.
    return parseRecord(raw) ?? defaultAppearance();
  }
  // Unified record absent: migrate the legacy per-value keys field by field.
  const density = readStored(DENSITY_KEY);
  const motion = readStored(MOTION_KEY);
  return {
    ...defaultAppearance(),
    density: isDensity(density) ? density : DEFAULT_DENSITY,
    motion: isMotion(motion) ? motion : DEFAULT_MOTION,
  };
}

function applyAppearance(state: AppearanceState) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.density = state.density;
  root.dataset.motion = state.motion;
  applyOptions(state);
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

// Persist first; only promote the committed state once storage confirms the write.
function commitAppearance(state: AppearanceState): boolean {
  if (!persist(state)) return false;
  snapshot = state;
  applyAppearance(state);
  notify();
  return true;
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
  | "previewHint"
  | "apply"
  | "cancel"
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
    resetHint: "Preview default appearance settings; choose Apply to keep them.",
    reset: "Reset",
    previewHint: "Changes preview immediately. Apply to save them, or cancel to restore the saved settings.",
    apply: "Apply",
    cancel: "Cancel",
    saveFailed: "Could not save appearance settings. Your preview is still active; try Apply again or cancel.",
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
    resetHint: "기본 화면 설정을 미리 확인합니다. 유지하려면 적용을 선택하세요.",
    reset: "초기화",
    previewHint: "변경 사항을 바로 미리 확인합니다. 적용하면 저장되고, 취소하면 저장된 설정으로 되돌립니다.",
    apply: "적용",
    cancel: "취소",
    saveFailed: "화면 설정을 저장하지 못했습니다. 미리보기는 유지됩니다. 적용을 다시 시도하거나 취소하세요.",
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
  const committed = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [draft, setDraft] = useState<AppearanceState | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const draftRef = useRef<AppearanceState | null>(null);
  draftRef.current = draft;
  const id = useId();
  const densityLabelId = `${id}-density`;
  const densityHintId = `${id}-density-hint`;
  const motionLabelId = `${id}-motion`;
  const motionHintId = `${id}-motion-hint`;

  // Roll back any unsaved preview when the panel unmounts.
  useEffect(() => {
    if (draftRef.current) applyAppearance(draftRef.current);
    return () => {
      applyAppearance(getSnapshot());
    };
  }, []);

  const shown = draft ?? committed;

  const preview = (patch: Partial<AppearanceState>) => {
    const next = { ...(draftRef.current ?? getSnapshot()), ...patch };
    draftRef.current = next;
    setDraft(next);
    applyAppearance(next);
  };

  const apply = () => {
    const target = draftRef.current ?? getSnapshot();
    if (commitAppearance(target)) {
      draftRef.current = null;
      setDraft(null);
      setSaveFailed(false);
    } else {
      setSaveFailed(true);
    }
  };

  const cancel = () => {
    draftRef.current = null;
    setDraft(null);
    applyAppearance(getSnapshot());
    setSaveFailed(false);
  };

  return (
    <>
      <AppearancePicker
        value={shown}
        onChange={(patch) => preview(patch)}
        lang={lang}
      />
      <div className="row">
        <div className="row-text">
          <div className="row-title" id={densityLabelId}>{copy.density}</div>
          <div className="row-desc" id={densityHintId}>{copy.densityHint}</div>
        </div>
        <div className="row-control">
          <Segmented
            value={shown.density}
            options={DENSITIES}
            optionLabel={(option) => copy[DENSITY_LABEL[option]]}
            labelledBy={densityLabelId}
            describedBy={densityHintId}
            onChange={(density) => preview({ density })}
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
            value={shown.motion}
            options={MOTION_PREFERENCES}
            optionLabel={(option) => copy[MOTION_LABEL[option]]}
            labelledBy={motionLabelId}
            describedBy={motionHintId}
            onChange={(motion) => preview({ motion })}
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
            onClick={() => preview({ ...defaultOptions, density: DEFAULT_DENSITY, motion: DEFAULT_MOTION })}
          >
            {copy.reset}
          </button>
        </div>
      </div>
      <div className="row">
        <div className="row-text">
          <div className="row-desc">{copy.previewHint}</div>
        </div>
        <div className="row-control">
          <button
            type="button"
            className="ghost-btn small"
            data-testid="appearance-cancel"
            onClick={cancel}
          >
            {copy.cancel}
          </button>
          <button
            type="button"
            className="ghost-btn small"
            data-testid="appearance-apply"
            onClick={apply}
          >
            {copy.apply}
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
