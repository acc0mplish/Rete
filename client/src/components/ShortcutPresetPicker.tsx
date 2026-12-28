import { useId } from "react";
import { t, useLang } from "../lib/i18n";
import type { RemoteSession } from "../lib/session";
import { SHORTCUT_PRESETS, shortcutGuide } from "../lib/shortcut-presets";
import { IconCheck } from "./Icons";
import "./shortcutPreset.css";

type PresetSession = Pick<RemoteSession, "shortcutMode" | "canCaptureKeyboard" | "setShortcutMode">;

const koreanModeNames = {
  local: "보내지 않음",
  fullscreen: "전체 화면에서만",
  focus: "원격 화면에 포커스가 있을 때",
};

export default function ShortcutPresetPicker({ s, canChange }: { s: PresetSession; canChange?: () => boolean }) {
  const id = useId();
  const lang = useLang();
  const current = shortcutGuide(s.shortcutMode, lang);
  const captureNotice = `${id}-capture`;

  return (
    <>
      <div className="dd-sep" />
      <fieldset className="shortcut-modes shortcut-presets" disabled={!s.canCaptureKeyboard}
        aria-describedby={!s.canCaptureKeyboard ? captureNotice : undefined}>
        <legend className="pop-title">
          {lang === "ko" ? "원격 화면으로 시스템 단축키 보내기" : t("shortcuts.title")}
        </legend>
        {!s.canCaptureKeyboard && (
          <p id={captureNotice} className="shortcut-preset-notice small" role="status">
            {lang === "ko" ? "현재 시스템 단축키를 캡처할 수 없습니다." : "System shortcuts cannot be captured right now."}
          </p>
        )}
        {SHORTCUT_PRESETS.map(({ id: preset, mode }) => {
          const guide = shortcutGuide(mode, lang);
          const modeName = lang === "ko" ? koreanModeNames[mode] : t(`shortcuts.${mode}`);
          const name = `${id}-${preset}`;
          const description = `${name}-description`;
          return (
            <label key={preset} className="dd-item toggle shortcut-preset-option">
              <span id={name}>{guide.title} · {modeName}</span>
              <input type="radio" className="visually-hidden" name={id} value={mode} checked={s.shortcutMode === mode}
                aria-labelledby={name} aria-describedby={description}
                onChange={() => {
                  if (canChange?.() === true) s.setShortcutMode(mode);
                }} />
              <IconCheck className="choice-check" />
              <span id={description} className="muted small shortcut-preset-description">
                {guide.behavior} {guide.limitation} {guide.release}
              </span>
            </label>
          );
        })}
      </fieldset>
      <details className="shortcut-preset-guide">
        <summary>
          {lang === "ko" ? "현재 단축키 안내" : "Current shortcut guide"} · {current.title}
        </summary>
        <p className="muted small">{current.behavior} {current.limitation} {current.release}</p>
      </details>
    </>
  );
}
