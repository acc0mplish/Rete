import { useId } from "react";
import { useLang } from "../lib/i18n";
import { isModifierMode, MODIFIER_MODES } from "../lib/modifier-mode";
import type { RemoteSession } from "../lib/session";

const copy = {
  en: {
    title: "Ctrl and Command mapping",
    restart: "Device-specific mapping selections reset when you restart the app.",
    reset: "Use the existing setting",
    strict: "Keep physical keys",
    swap: "Swap Ctrl and Meta",
    hybrid: "Swap when exactly one device is a Mac",
    legacy: "This session follows the existing setting.",
    swapped: "Ctrl and Meta are swapped on each side.",
    physical: "Ctrl and Meta keep their physical mapping.",
  },
  ko: {
    title: "Ctrl 및 Command 매핑",
    restart: "앱을 다시 시작하면 기기별 매핑 선택이 초기화됩니다.",
    reset: "기존 설정 사용",
    strict: "물리 키 유지",
    swap: "Ctrl과 Meta 교환",
    hybrid: "두 기기 중 한 대만 Mac일 때 교환",
    legacy: "이 세션은 기존 설정을 따릅니다.",
    swapped: "왼쪽과 오른쪽 모두 같은 쪽의 Ctrl과 Meta가 교환됩니다.",
    physical: "Ctrl과 Meta의 물리 키 매핑을 유지합니다.",
  },
};

export function ModifierPicker({ s }: { s: RemoteSession }) {
  const id = useId();
  const messages = copy[useLang()];
  return (
    <fieldset className="shortcut-modes" disabled={!s.canSetModifierMode} aria-describedby={`${id} ${id}-restart`}>
      <legend>{messages.title}</legend>
      {MODIFIER_MODES.map((mode) => (
        <label className="dd-item toggle" key={mode}>
          <span>{messages[mode]}</span>
          <input type="radio" name={id} value={mode} checked={s.modifierMode === mode} onChange={() => s.setModifierMode(mode)} />
        </label>
      ))}
      {isModifierMode(s.modifierMode) && (
        <button type="button" className="dd-item" onClick={() => s.resetModifierMode()}>
          {messages.reset}
        </button>
      )}
      <p id={id} className="dd-item" aria-live="polite">
        {s.modifierMode === undefined && <>{messages.legacy} </>}
        {s.effectiveModifierSwap ? messages.swapped : messages.physical}
      </p>
      <p id={`${id}-restart`} className="dd-item">{messages.restart}</p>
    </fieldset>
  );
}
