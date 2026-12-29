import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { BUILD_PROFILE, EXCLUDED_MODULE_IDS } from "virtual:rete-module-routes";
import type { Backend } from "../lib/api";
import type { Lang } from "../lib/i18n";
import { toolbarPreferences, type ToolbarPreferences } from "../lib/toolbar-preferences";
import { moduleUiRegistration } from "../modules/ui-registry";

type Platform = Backend["kind"];

export function toolbarPreferencesAvailable(platform: Platform): boolean {
  if (import.meta.env.VITE_RETE_TOOLBAR !== "1") return false;
  if (BUILD_PROFILE !== "full" && BUILD_PROFILE !== "controller") return false;
  const owner = platform === "web" ? "console.web" : "core.ui-shell";
  return !EXCLUDED_MODULE_IDS.includes(owner) && moduleUiRegistration(owner)?.manifest.defaultEnabled === true;
}

const noSnapshot = () => undefined;
const noSubscribe = () => () => {};

export const useToolbarPreferences = import.meta.env.VITE_RETE_TOOLBAR === "1"
  ? function useEnabledToolbarPreferences(platform: Platform, active = true) {
      const enabled = active && toolbarPreferencesAvailable(platform);
      return useSyncExternalStore(
        enabled ? subscribe : noSubscribe,
        enabled ? getSnapshot : noSnapshot,
        noSnapshot,
      );
    }
  : (_platform: Platform, _active?: boolean) => undefined;

function subscribe(listener: () => void) {
  return toolbarPreferences().subscribe(listener);
}

function getSnapshot() {
  return toolbarPreferences().get();
}

const copy = {
  en: {
    positionHint: "With auto-hide on, move the pointer to the selected edge to show the toolbar in full screen.",
    autoHide: ["Auto-hide the toolbar", "Hide the toolbar when the pointer moves away in full screen."],
    stats: ["Show live statistics", "Show frame rate, bitrate, latency, and resolution during a live session."],
    encoder: ["Show encoder badge", "Show codec and hardware or software encoding during a live session."],
    saveFailed: "Toolbar preferences could not be saved.",
  },
  ko: {
    positionHint: "자동 숨김이 켜져 있으면 전체 화면에서 선택한 가장자리로 포인터를 옮겨 도구 모음을 표시할 수 있습니다.",
    autoHide: ["도구 모음 자동 숨김", "전체 화면에서 포인터가 도구 모음을 벗어나면 숨깁니다."],
    stats: ["실시간 통계 표시", "연결 중 프레임률, 비트 전송률, 지연 시간, 해상도를 표시합니다."],
    encoder: ["인코더 배지 표시", "연결 중 코덱과 하드웨어 또는 소프트웨어 인코딩 여부를 표시합니다."],
    saveFailed: "도구 모음 설정을 저장하지 못했습니다.",
  },
};

export function toolbarPositionHint(lang: Lang) {
  return copy[lang].positionHint;
}

const preferenceKeys: readonly (keyof ToolbarPreferences)[] = ["autoHide", "stats", "encoder"];

export function ToolbarPreferencesRows({ platform, lang }: { platform: Platform; lang: Lang }) {
  const id = useId();
  const [saveFailed, setSaveFailed] = useState(false);
  const preferences = useToolbarPreferences(platform);
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    pending.current = controller;
    return () => controller.abort();
  }, [platform]);
  if (import.meta.env.VITE_RETE_TOOLBAR !== "1" || !toolbarPreferencesAvailable(platform)) return null;

  const messages = copy[lang];
  async function save(key: keyof ToolbarPreferences, checked: boolean) {
    if (!pending.current) return;
    const { signal } = pending.current;
    const saved = await toolbarPreferences().set({ [key]: checked }, signal);
    if (!signal.aborted) setSaveFailed(!saved);
  }

  return (
    <>
      {preferenceKeys.map((key) => {
        const controlId = `${id}-${key}`;
        const [title, description] = messages[key];
        return (
          <div className="row" key={key}>
            <div className="row-text">
              <label className="row-title" htmlFor={controlId}>{title}</label>
              <div className="row-desc" id={`${controlId}-hint`}>{description}</div>
            </div>
            <div className="row-control">
              <input
                id={controlId}
                type="checkbox"
                {...{ switch: "" }}
                role="switch"
                aria-describedby={`${controlId}-hint`}
                className="switch"
                checked={preferences?.[key] ?? true}
                onChange={(event) => save(key, event.currentTarget.checked)}
              />
            </div>
          </div>
        );
      })}
      {saveFailed && <div className="row"><div className="row-desc" role="alert">{messages.saveFailed}</div></div>}
    </>
  );
}
