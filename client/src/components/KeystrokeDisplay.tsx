import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { BUILD_PROFILE, EXCLUDED_MODULE_IDS } from "virtual:rete-module-routes";
import type { ModuleId } from "../generated/moduleRegistry";
import { api } from "../lib/api";
import { useLang } from "../lib/i18n";
import { localNavigationAction, type NavigationAction } from "../lib/keystroke-display";
import { moduleUiRegistration } from "../modules/ui-registry";
import styles from "./keystrokeDisplay.css?inline";

const copy = {
  en: {
    toggle: "Show navigation keys",
    hint: "Focus this button to show local navigation keys.",
    pageUp: "Page Up", pageDown: "Page Down", home: "Home", end: "End",
    left: "Left arrow", up: "Up arrow", right: "Right arrow", down: "Down arrow",
  },
  ko: {
    toggle: "탐색 키 표시",
    hint: "이 버튼에 포커스를 두면 로컬 탐색 키가 표시됩니다.",
    pageUp: "페이지 위로", pageDown: "페이지 아래로", home: "처음", end: "끝",
    left: "왼쪽 방향키", up: "위쪽 방향키", right: "오른쪽 방향키", down: "아래쪽 방향키",
  },
};

function moduleEnabled(id: ModuleId): boolean {
  return !EXCLUDED_MODULE_IDS.includes(id) && moduleUiRegistration(id)?.manifest.defaultEnabled === true;
}

function available(): boolean {
  if (BUILD_PROFILE !== "full" && BUILD_PROFILE !== "controller") return false;
  const owner = import.meta.env.RETE_DESKTOP
    ? api.kind === "desktop" && moduleEnabled("core.ui-shell")
    : api.kind === "web" && moduleEnabled("console.web");
  return owner && moduleEnabled("core.controller");
}

export default function KeystrokeDisplay({ toolbar }: { toolbar: RefObject<HTMLElement | null> }) {
  const [eligible, setEligible] = useState(false);
  useLayoutEffect(() => {
    const header = toolbar.current;
    setEligible(Boolean(header && header.ownerDocument === document && window.top === window
      && !window.opener && !header.closest(".terminal-view, [contenteditable]")));
  }, [toolbar]);
  return eligible && available() ? <NavigationDisplay /> : null;
}

function NavigationDisplay() {
  const labels = copy[useLang()];
  const [enabled, setEnabled] = useState(false);
  const [action, setAction] = useState<NavigationAction>();
  const control = useRef<HTMLButtonElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const clear = useCallback(() => {
    window.clearTimeout(timer.current);
    setAction(undefined);
  }, []);

  useLayoutEffect(() => {
    const button = control.current;
    if (!enabled || !button) return;
    button.addEventListener("keydown", show);
    button.addEventListener("blur", clear);
    window.addEventListener("blur", clear);
    window.addEventListener("pagehide", clear);
    document.addEventListener("visibilitychange", clear);
    return () => {
      window.clearTimeout(timer.current);
      button.removeEventListener("keydown", show);
      button.removeEventListener("blur", clear);
      window.removeEventListener("blur", clear);
      window.removeEventListener("pagehide", clear);
      document.removeEventListener("visibilitychange", clear);
    };

    function show(event: KeyboardEvent) {
      if (!button || event.target !== button || document.activeElement !== button || !document.hasFocus()
        || document.visibilityState !== "visible" || document.pointerLockElement
        || button.isContentEditable) return;

      const next = localNavigationAction(event);
      if (!next) return;
      window.clearTimeout(timer.current);
      setAction(next);
      timer.current = window.setTimeout(clear, 1200);
    }
  }, [enabled, clear]);

  return (
    <div className="keystroke-display">
      <style>{styles}</style>
      <button
        ref={control}
        type="button"
        className="tb-btn"
        aria-pressed={enabled}
        title={labels.hint}
        onClick={() => {
          clear();
          setEnabled(!enabled);
        }}
      >
        {labels.toggle}
      </button>
      <span className="keystroke-display-status" role="status">
        {enabled && action ? labels[action] : null}
      </span>
    </div>
  );
}
