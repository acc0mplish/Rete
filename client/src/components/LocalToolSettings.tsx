import { useId, useLayoutEffect, useRef, useState } from "react";
import { localToolPreferences, type LocalTool } from "../lib/local-tool-preferences";
import { localToolAvailable, useLocalToolEnabled } from "../modules/local-tools";
import { BuildModules } from "./BuildModules";

type Language = "ko" | "en";
type ToolMessages = readonly [title: string, description: string];

export function LocalToolSettings({ lang, hideBuild }: { lang: Language; hideBuild?: boolean }) {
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
      {import.meta.env.VITE_RETE_MINIMAP === "1" && localToolAvailable("ui.minimap") && (
        <LocalToolRow
          tool="ui.minimap"
          lang={lang}
          testId="local-tool-minimap"
          messages={lang === "ko"
            ? ["화면 미니맵 사용", "원격 화면에서 현재 보고 있는 영역을 미니맵에 표시합니다."]
            : ["Use viewport minimap", "Show the visible area of the remote screen on a minimap."]}
        />
      )}
      {import.meta.env.VITE_RETE_LOCAL_POWER === "1" && localToolAvailable("ui.power-state") && (
        <LocalToolRow
          tool="ui.power-state"
          lang={lang}
          testId="local-tool-power-state"
          messages={lang === "ko"
            ? ["이 기기의 배터리 상태 표시", "세션 도구 모음에 이 기기의 배터리 상태만 표시합니다."]
            : ["Show battery status on this device", "Show only the local battery status in the session toolbar."]}
        />
      )}
      {import.meta.env.VITE_RETE_LOCAL_HISTORY === "1" && localToolAvailable("ui.history") && (
        <LocalToolRow
          tool="ui.history"
          lang={lang}
          testId="local-tool-history"
          messages={lang === "ko"
            ? ["로컬 연결 이력 사용", "기록에는 별도 동의가 필요합니다. 이 도구를 끄면 기록이 중단되고 기존 이력과 기록 동의는 보존됩니다."]
            : ["Use local connection history", "Recording requires separate consent. Turning off this tool stops recording and keeps existing history and recording consent."]}
        />
      )}
      {import.meta.env.VITE_RETE_WORKSPACE_LAYOUT === "1" && localToolAvailable("ui.workspace") && (
        <LocalToolRow
          tool="ui.workspace"
          lang={lang}
          testId="local-tool-workspace"
          messages={lang === "ko"
            ? ["작업 공간 배치 사용", "홈과 그리드에서 배치를 미리 봅니다. 도구를 꺼도 저장한 배치는 보존됩니다."]
            : ["Use workspace layout", "Preview the layout on Home and in the grid. Turning off this tool keeps the saved layout."]}
        />
      )}
      {import.meta.env.VITE_RETE_LOCAL_SNIPPETS === "1" && localToolAvailable("ui.snippets") && (
        <LocalToolRow
          tool="ui.snippets"
          lang={lang}
          testId="local-tool-snippets"
          messages={lang === "ko"
            ? ["로컬 스니펫 사용", "도구를 끄면 미저장 본문과 검색어가 지워지고 저장한 스니펫은 보존됩니다."]
            : ["Use local snippets", "Turning off this tool clears unsaved text and the search query and keeps saved snippets."]}
        />
      )}
      {import.meta.env.RETE_DESKTOP === true && import.meta.env.VITE_RETE_BACKUP === "1"
        && localToolAvailable("ui.backup") && (
        <LocalToolRow
          tool="ui.backup"
          lang={lang}
          testId="local-tool-backup"
          messages={lang === "ko"
            ? ["암호화 설정 백업 사용", "도구 모음과 저장된 기기의 화면 설정만 백업합니다. 기기 주소, 제어 코드, 공개키, 계정, 세션 및 보안 정보는 제외됩니다."]
            : ["Use encrypted settings backup", "Backs up only toolbar and saved-device view settings. Device addresses, control codes, public keys, accounts, sessions, and security data are excluded."]}
        />
      )}
      {import.meta.env.VITE_RETE_REDESIGN === "1" && !hideBuild && <BuildModules lang={lang} />}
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
  const pending = useRef<AbortController | null>(null);
  const [waiting, setWaiting] = useState(false);
  useLayoutEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
  }, [tool]);
  async function change(value: boolean) {
    const preferences = localToolPreferences();
    if (tool !== "ui.backup") {
      setSaveFailed(!preferences.set(tool, value));
      return;
    }
    if (pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setWaiting(true);
    setSaveFailed(false);
    const ok = await preferences.setBackup(value, request.signal, () => localToolAvailable(tool));
    if (pending.current !== request) return;
    pending.current = null;
    setWaiting(false);
    setSaveFailed(!ok);
  }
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
        {waiting && <button type="button" onClick={() => {
          pending.current?.abort();
          pending.current = null;
          setWaiting(false);
        }}>{lang === "ko" ? "취소" : "Cancel"}</button>}
        <input
          id={id}
          type="checkbox"
          {...{ switch: "" }}
          role="switch"
          aria-describedby={saveFailed ? `${hintId} ${errorId}` : hintId}
          className="switch"
          data-testid={testId}
          checked={checked}
          disabled={waiting}
          onChange={(event) => void change(event.currentTarget.checked)}
        />
      </div>
    </div>
  );
}
