import { useId, useState, type CSSProperties } from "react";
import { useLang, type Lang } from "../lib/i18n";
import {
  maxWorkspaceTabs, restoreWorkspaceLayout, saveWorkspaceLayout, workspaceColumns,
  type WorkspaceLayout as Layout,
} from "../lib/workspace-layout-storage";
import "./workspaceLayout.css";

type Notice = "saved" | "restored" | "missing" | "invalid" | "unavailable" | "saveFailed";

type Copy = Record<Notice | "title" | "hint" | "columns" | "save" | "restore" |
  "draft" | "snapshot" | "tooMany" | "restoreHint", string> & {
  count: (layout: Layout) => string;
};

const copy: Record<Lang, Copy> = {
  en: {
    title: "Workspace layout preview",
    restoreHint: "Preview the layout saved on this device without opening tabs or reconnecting.",
    hint: "Save the current desktop tab count and your choice of columns on this device. Restore displays the saved layout in this preview.",
    columns: "Preview columns",
    save: "Save current layout",
    restore: "Restore saved preview",
    draft: "Current layout preview",
    snapshot: "Saved layout preview",
    count: ({ tabCount, columns }) => `${tabCount} tabs · ${columns} columns`,
    saved: "Layout saved on this device.",
    restored: "Saved layout restored to the preview.",
    missing: "No saved layout on this device.",
    invalid: "The saved layout is invalid.",
    unavailable: "Local storage is unavailable.",
    saveFailed: "Could not save the layout on this device.",
    tooMany: "This layout has too many tabs to save.",
  },
  ko: {
    title: "작업 레이아웃 미리보기",
    restoreHint: "탭을 열거나 다시 연결하지 않고 이 기기에 저장된 배치를 미리 봅니다.",
    hint: "현재 데스크톱 탭 수와 선택한 열 수를 이 기기에 저장합니다. 복원하면 저장된 배치를 이 미리보기에 표시합니다.",
    columns: "미리보기 열 수",
    save: "현재 배치 저장",
    restore: "저장된 미리보기 복원",
    draft: "현재 배치 미리보기",
    snapshot: "저장된 배치 미리보기",
    count: ({ tabCount, columns }) => `탭 ${tabCount}개 · ${columns}열`,
    saved: "이 기기에 배치를 저장했습니다.",
    restored: "저장된 배치를 미리보기에 복원했습니다.",
    missing: "이 기기에 저장된 배치가 없습니다.",
    invalid: "저장된 배치가 올바르지 않습니다.",
    unavailable: "로컬 저장소를 사용할 수 없습니다.",
    saveFailed: "이 기기에 배치를 저장하지 못했습니다.",
    tooMany: "탭이 너무 많아 이 배치를 저장할 수 없습니다.",
  },
};

type Props = { home: true } | { home?: false; tabCount: number; defaultColumns: number };

export default function WorkspaceLayout(props: Props) {
  const strings = copy[useLang()];
  const columnsId = useId();
  const [columns, setColumns] = useState<number | null>(null);
  const [restored, setRestored] = useState<Layout | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const current = props.home || props.tabCount === 0 ? null
    : { columns: columns ?? props.defaultColumns, tabCount: props.tabCount };
  const preview = restored ?? current;

  function save() {
    if (!current) return;
    setRestored(null);
    setNotice(saveWorkspaceLayout(current) ? "saved" : "saveFailed");
  }

  function restore() {
    const result = restoreWorkspaceLayout();
    setRestored(result.status === "restored" ? result.layout : null);
    setNotice(result.status);
  }

  return (
    <details className="workspace-layout" data-home={props.home}>
      <summary>{strings.title}</summary>
      <div className="workspace-layout-body">
        <p>{current ? strings.hint : strings.restoreHint}</p>
        {current && <div className="workspace-layout-actions">
          <label htmlFor={columnsId}>{strings.columns}</label>
          <select id={columnsId} value={current.columns} onChange={(event) => {
            setColumns(Number(event.target.value));
            setRestored(null);
            setNotice(null);
          }}>
            {workspaceColumns.map((value) => <option key={value} value={value}>{value}</option>)}
          </select>
        </div>}
        <div className="workspace-layout-actions">
          {current && <button type="button" className="ghost-btn small" onClick={save} disabled={current.tabCount > maxWorkspaceTabs}>{strings.save}</button>}
          <button type="button" className="ghost-btn small" onClick={restore}>{strings.restore}</button>
        </div>
        {current && current.tabCount > maxWorkspaceTabs && <p>{strings.tooMany}</p>}
        <p role="status">{notice && strings[notice]}</p>
        {preview && preview.tabCount <= maxWorkspaceTabs && (
          <figure>
            <figcaption>{restored ? strings.snapshot : strings.draft} · {strings.count(preview)}</figcaption>
            <div className="workspace-layout-slots" aria-hidden="true"
              style={{ "--workspace-layout-columns": preview.columns } as CSSProperties}>
              {Array.from({ length: preview.tabCount }, (_, index) => <span key={index}>{index + 1}</span>)}
            </div>
          </figure>
        )}
      </div>
    </details>
  );
}
