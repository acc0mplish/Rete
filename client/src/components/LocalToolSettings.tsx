import { useId, useState } from "react";
import { localToolPreferences, type LocalTool } from "../lib/local-tool-preferences";
import { localToolAvailable, useLocalToolEnabled } from "../modules/local-tools";

type Language = "ko" | "en";
type ToolMessages = readonly [title: string, description: string];

export function LocalToolSettings({ lang }: { lang: Language }) {
  return (
    <>
      {import.meta.env.VITE_RETE_PALETTE === "1" && localToolAvailable("ui.palette") && (
        <LocalToolRow
          tool="ui.palette"
          lang={lang}
          testId="local-tool-palette"
          messages={lang === "ko"
            ? ["명령 팔레트 표시", "홈에서 명령 팔레트와 열기 단축키를 사용합니다."]
            : ["Show command palette", "Enable the command palette and its opening shortcut on Home."]}
        />
      )}
      {import.meta.env.VITE_RETE_HOME === "1" && localToolAvailable("ui.home") && (
        <LocalToolRow
          tool="ui.home"
          lang={lang}
          testId="local-tool-home"
          messages={lang === "ko"
            ? ["홈 빠른 도구 표시", "홈의 빠른 도구와 명령 팔레트의 관련 명령을 표시합니다."]
            : ["Show home quick tools", "Show quick tools on Home and their commands in the command palette."]}
        />
      )}
      {import.meta.env.RETE_DESKTOP && import.meta.env.VITE_RETE_KEYS === "1"
        && localToolAvailable("ui.keys") && (
        <LocalToolRow
          tool="ui.keys"
          lang={lang}
          testId="local-tool-keys"
          messages={lang === "ko"
            ? ["단축키 프리셋 표시", "프리셋을 숨기면 기본 단축키 선택기로 돌아갑니다. 세션 입력 전송 모드는 그대로 유지됩니다."]
            : ["Show shortcut presets", "Hiding presets restores the standard shortcut picker and leaves the session input mode unchanged."]}
        />
      )}
    </>
  );
}

function LocalToolRow({ tool, lang, testId, messages }: {
  tool: LocalTool;
  lang: Language;
  testId: string;
  messages: ToolMessages;
}) {
  const id = useId();
  const checked = useLocalToolEnabled(tool);
  const [saveFailed, setSaveFailed] = useState(false);
  const [title, description] = messages;
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;

  return (
    <div className="row">
      <div className="row-text">
        <label className="row-title" htmlFor={id}>{title}</label>
        <div className="row-desc" id={hintId}>{description}</div>
        {saveFailed && (
          <div className="row-desc" id={errorId} role="alert">
            {lang === "ko" ? "이 설정을 저장하지 못했습니다." : "This preference could not be saved."}
          </div>
        )}
      </div>
      <div className="row-control">
        <input
          id={id}
          type="checkbox"
          {...{ switch: "" }}
          role="switch"
          aria-describedby={saveFailed ? `${hintId} ${errorId}` : hintId}
          className="switch"
          data-testid={testId}
          checked={checked}
          onChange={(event) => setSaveFailed(!localToolPreferences().set(tool, event.currentTarget.checked))}
        />
      </div>
    </div>
  );
}
