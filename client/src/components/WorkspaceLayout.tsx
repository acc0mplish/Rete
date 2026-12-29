import { useId, useState, type CSSProperties } from "react";
import { useLang, type Lang } from "../lib/i18n";
import {
  maxWorkspaceTabs, restoreWorkspaceLayout, saveWorkspaceLayout, workspaceColumns,
  type WorkspaceLayout as Layout,
} from "../lib/workspace-layout-storage";
import "./workspaceLayout.css";

type Notice = "saved" | "restored" | "missing" | "invalid" | "unavailable" | "saveFailed";

type Copy = Record<Notice | "title" | "hint" | "columns" | "position" | "earlier" |
  "later" | "order" | "emptyOrder" | "save" | "restore" |
  "draft" | "snapshot" | "tooMany" | "restoreHint", string> & {
  count: (layout: Layout) => string;
  slotOption: (position: number, slot: number) => string;
};

const copy: Record<Lang, Copy> = {
  en: {
    title: "Workspace layout preview",
    restoreHint: "Preview the layout saved on this device without opening tabs or reconnecting.",
    hint: "Arrange the numbered slots and save their order and column count on this device.",
    columns: "Preview columns",
    position: "Select position",
    earlier: "Move earlier",
    later: "Move later",
    order: "Slot order",
    emptyOrder: "No slots",
    slotOption: (position, slot) => `Position ${position}, slot ${slot}`,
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
    hint: "번호로 표시된 슬롯을 배치하고 순서와 열 수를 이 기기에 저장합니다.",
    columns: "미리보기 열 수",
    position: "위치 선택",
    earlier: "앞으로 이동",
    later: "뒤로 이동",
    order: "슬롯 순서",
    emptyOrder: "슬롯 없음",
    slotOption: (position, slot) => `${position}번째 위치, ${slot}번 슬롯`,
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

function slotOrder(layout: Layout): readonly number[] {
  return layout.order ?? Array.from({ length: layout.tabCount }, (_, index) => index + 1);
}

export default function WorkspaceLayout(props: Props) {
  const strings = copy[useLang()];
  const columnsId = useId();
  const slotId = useId();
  const tabCount = props.home ? null : props.tabCount;
  const [previousTabCount, setPreviousTabCount] = useState(tabCount);
  const [columns, setColumns] = useState<number | null>(null);
  const [order, setOrder] = useState<readonly number[]>();
  const [position, setPosition] = useState(1);
  const [restored, setRestored] = useState<Layout | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  if (tabCount !== previousTabCount) {
    setPreviousTabCount(tabCount);
    setColumns(null);
    setOrder(undefined);
    setPosition(1);
    setRestored(null);
    setNotice(null);
  }

  const current = props.home || props.tabCount === 0 ? null
    : { columns: columns ?? props.defaultColumns, tabCount: props.tabCount, order };
  const draftOrder = current && current.tabCount <= maxWorkspaceTabs ? slotOrder(current) : null;
  const preview = restored ?? current;
  const previewOrder = preview && preview.tabCount <= maxWorkspaceTabs ? slotOrder(preview) : null;

  function exitPreview() {
    setRestored(null);
    setNotice(null);
  }

  function moveSlot(offset: -1 | 1) {
    const destination = position + offset;
    if (!draftOrder || destination < 1 || destination > draftOrder.length) return;
    const nextOrder = [...draftOrder];
    const [slot] = nextOrder.splice(position - 1, 1);
    if (slot === undefined) return;
    nextOrder.splice(destination - 1, 0, slot);
    setOrder(nextOrder);
    setPosition(destination);
    exitPreview();
  }

  function save() {
    if (!current || !draftOrder) return;
    setRestored(null);
    const layout = { ...current, order: draftOrder };
    setNotice(saveWorkspaceLayout(layout) ? "saved" : "saveFailed");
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
            exitPreview();
          }}>
            {workspaceColumns.map((value) => <option key={value} value={value}>{value}</option>)}
          </select>
        </div>}
        {draftOrder && <div className="workspace-layout-actions workspace-layout-reorder">
          <label htmlFor={slotId}>{strings.position}</label>
          <select id={slotId} data-testid="workspace-slot" value={position} onChange={(event) => {
            setPosition(Number(event.target.value));
            exitPreview();
          }}>
            {draftOrder.map((slot, index) => (
              <option key={index + 1} value={index + 1}>{strings.slotOption(index + 1, slot)}</option>
            ))}
          </select>
          <button type="button" className="ghost-btn small" data-testid="workspace-earlier"
            aria-disabled={position === 1} onClick={() => moveSlot(-1)}>{strings.earlier}</button>
          <button type="button" className="ghost-btn small" data-testid="workspace-later"
            aria-disabled={position === draftOrder.length} onClick={() => moveSlot(1)}>{strings.later}</button>
        </div>}
        <div className="workspace-layout-actions">
          {current && <button type="button" className="ghost-btn small" data-testid="workspace-save" onClick={save} disabled={!draftOrder}>{strings.save}</button>}
          <button type="button" className="ghost-btn small" data-testid="workspace-restore" onClick={restore}>{strings.restore}</button>
        </div>
        {current && current.tabCount > maxWorkspaceTabs && <p>{strings.tooMany}</p>}
        <p role="status">{notice && strings[notice]}</p>
        {preview && previewOrder && (
          <figure>
            <figcaption>{restored ? strings.snapshot : strings.draft} · {strings.count(preview)}</figcaption>
            <p className="workspace-layout-order" aria-live="polite">
              {strings.order}{": "}{previewOrder.length ? previewOrder.join(", ") : strings.emptyOrder}
            </p>
            <div className="workspace-layout-slots" aria-hidden="true"
              style={{ "--workspace-layout-columns": preview.columns } as CSSProperties}>
              {previewOrder.map((slot) => <span key={slot}>{slot}</span>)}
            </div>
          </figure>
        )}
      </div>
    </details>
  );
}
