import type { ShortcutMode } from "./keyboard-lock";

export const SHORTCUT_PRESETS = [
  { id: "office", mode: "local" },
  { id: "game", mode: "fullscreen" },
  { id: "support", mode: "focus" },
] as const;

type ShortcutLanguage = "ko" | "en";
type ShortcutGuide = {
  title: string;
  behavior: string;
  limitation: string;
  release: string;
};

const limitations = {
  ko: "일반 키는 원격 화면에 입력할 수 있습니다. 시스템 단축키 캡처는 OS와 브라우저 제한을 따르며, Ctrl+Alt+Del 같은 OS 예약 조합의 전송은 보장되지 않습니다.",
  en: "Regular keys can still be sent to the remote session. System shortcut capture depends on OS and browser limits. OS-reserved combinations such as Ctrl+Alt+Del may not be sent.",
};

const sessionScope = {
  ko: "프리셋 변경은 현재 연결에만 적용됩니다.",
  en: "Changing the preset applies only to the current connection.",
};

const guides: Record<ShortcutLanguage, Record<ShortcutMode, ShortcutGuide>> = {
  ko: {
    local: {
      title: "사무",
      behavior: "시스템 단축키를 캡처하지 않습니다.",
      limitation: limitations.ko,
      release: `시스템 단축키 캡처를 해제할 필요가 없습니다. ${sessionScope.ko}`,
    },
    fullscreen: {
      title: "게임",
      behavior: "전체 화면에서 원격 화면에 포커스가 있을 때만 시스템 단축키 캡처를 요청합니다.",
      limitation: limitations.ko,
      release: `Esc를 길게 눌러 전체 화면을 종료하고 캡처를 해제합니다. ${sessionScope.ko}`,
    },
    focus: {
      title: "지원",
      behavior: "원격 화면을 클릭해 포커스를 주면 시스템 단축키 캡처를 요청합니다.",
      limitation: limitations.ko,
      release: `Esc를 길게 눌러 캡처를 해제합니다. ${sessionScope.ko}`,
    },
  },
  en: {
    local: {
      title: "Office",
      behavior: "System shortcuts are left uncaptured.",
      limitation: limitations.en,
      release: `There is no system shortcut capture to release. ${sessionScope.en}`,
    },
    fullscreen: {
      title: "Game",
      behavior: "Requests system shortcut capture only when the remote screen has focus in full screen.",
      limitation: limitations.en,
      release: `Press and hold Esc to exit full screen and release capture. ${sessionScope.en}`,
    },
    focus: {
      title: "Support",
      behavior: "Requests system shortcut capture when you click the remote screen and it has focus.",
      limitation: limitations.en,
      release: `Press and hold Esc to release capture. ${sessionScope.en}`,
    },
  },
};

export function shortcutGuide(mode: ShortcutMode, lang: ShortcutLanguage): ShortcutGuide {
  return { ...guides[lang][mode] };
}
