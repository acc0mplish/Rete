import { useId, useState, type ReactNode } from "react";
import { useLang, type Lang } from "../lib/i18n";
import {
  maxWorkspaceTabs, restoreWorkspaceLayout, saveWorkspaceLayout, workspaceColumns,
  type WorkspaceLayout as Layout,
} from "../lib/workspace-layout-storage";
import { selectedWorkspaceSlot, workspaceTabOrder } from "../lib/workspace-tabs";
import WorkspaceTabs from "./WorkspaceTabs";
import "./workspaceLayout.css";

type Notice = "saved" | "restored" | "missing" | "invalid" | "unavailable" | "saveFailed" | "mismatch";

type Copy = Record<Notice | "title" | "hint" | "columns" | "position" | "earlier" |
  "later" | "order" | "emptyOrder" | "save" | "restore" |
  "tooMany" | "restoreHint", string> & {
  count: (layout: Layout) => string;
  slotOption: (position: number, slot: number) => string;
};

const copy: Record<Lang, Copy> = {
  en: {
    title: "Workspace layout",
    restoreHint: "Restore offline tabs saved on this device.",
    hint: "Save the slot order, selected slot, and column count on this device.",
    columns: "Columns",
    position: "Select position",
    earlier: "Move earlier",
    later: "Move later",
    order: "Slot order",
    emptyOrder: "No slots",
    slotOption: (position, slot) => `Position ${position}, slot ${slot}`,
    save: "Save current layout",
    restore: "Restore saved layout",
    count: ({ tabCount, columns }) => `${tabCount} tabs · ${columns} columns`,
    saved: "Layout saved on this device.",
    restored: "Saved layout restored.",
    mismatch: "The saved layout has a different tab count.",
    missing: "No saved layout on this device.",
    invalid: "The saved layout is invalid.",
    unavailable: "Local storage is unavailable.",
    saveFailed: "Could not save the layout on this device.",
    tooMany: "This layout has too many tabs to save.",
  },
  ko: {
    title: "작업 레이아웃",
    restoreHint: "이 기기에 저장된 오프라인 탭을 복원합니다.",
    hint: "슬롯 순서, 선택한 슬롯, 열 수를 이 기기에 저장합니다.",
    columns: "열 수",
    position: "위치 선택",
    earlier: "앞으로 이동",
    later: "뒤로 이동",
    order: "슬롯 순서",
    emptyOrder: "슬롯 없음",
    slotOption: (position, slot) => `${position}번째 위치, ${slot}번 슬롯`,
    save: "현재 배치 저장",
    restore: "저장된 배치 복원",
    count: ({ tabCount, columns }) => `탭 ${tabCount}개 · ${columns}열`,
    saved: "이 기기에 배치를 저장했습니다.",
    restored: "저장된 배치를 복원했습니다.",
    mismatch: "저장된 배치의 탭 수가 현재 탭 수와 다릅니다.",
    missing: "이 기기에 저장된 배치가 없습니다.",
    invalid: "저장된 배치가 올바르지 않습니다.",
    unavailable: "로컬 저장소를 사용할 수 없습니다.",
    saveFailed: "이 기기에 배치를 저장하지 못했습니다.",
    tooMany: "탭이 너무 많아 이 배치를 저장할 수 없습니다.",
  },
};

type Props = { home: true } | {
  home?: false;
  tabCount: number;
  defaultColumns: number;
  renderGrid?: (columns: number, order?: readonly number[]) => ReactNode;
};

function loadEditor(tabCount: number | null): { draft: Layout | null; notice: Notice | null } {
  const result = restoreWorkspaceLayout();
  if (result.status !== "restored") {
    return { draft: null, notice: result.status === "missing" ? null : result.status };
  }
  return tabCount === null || result.layout.tabCount === tabCount
    ? { draft: result.layout, notice: null } : { draft: null, notice: "mismatch" };
}

export default function WorkspaceLayout(props: Props) {
  const strings = copy[useLang()];
  const columnsId = useId();
  const slotId = useId();
  const tabCount = props.home ? null : props.tabCount;
  const [editor, setEditor] = useState(() => ({ tabCount, ...loadEditor(tabCount) }));
  const activeEditor = editor.tabCount === tabCount ? editor : { tabCount, ...loadEditor(tabCount) };
  if (activeEditor !== editor) setEditor(activeEditor);
  const { draft, notice } = activeEditor;

  function setNotice(notice: Notice) {
    setEditor({ ...editor, notice });
  }

  const current = draft ?? (props.home || props.tabCount === 0 ? null
    : { columns: props.defaultColumns, tabCount: props.tabCount });
  const order = current && current.tabCount <= maxWorkspaceTabs ? workspaceTabOrder(current) : undefined;
  const selected = current && order ? selectedWorkspaceSlot(current, order) : null;
  const position = selected === null ? 0 : (order?.indexOf(selected) ?? -1) + 1;

  function edit(changes: Partial<Layout>) {
    if (!current) return;
    setEditor({ tabCount, draft: { ...current, ...changes }, notice: null });
  }

  function moveSlot(offset: -1 | 1) {
    const destination = position + offset;
    if (!order || selected === null || destination < 1 || destination > order.length) return;
    const nextOrder = [...order];
    nextOrder.splice(position - 1, 1);
    nextOrder.splice(destination - 1, 0, selected);
    edit({ order: nextOrder, selectedSlot: selected });
  }

  function save() {
    if (!current || !order) return;
    setNotice(saveWorkspaceLayout({ ...current, order, selectedSlot: selected }) ? "saved" : "saveFailed");
  }

  function restore() {
    const result = restoreWorkspaceLayout();
    if (result.status !== "restored") {
      setNotice(result.status);
      return;
    }
    if (!props.home && result.layout.tabCount !== props.tabCount) {
      setNotice("mismatch");
      return;
    }
    setEditor({ tabCount, draft: result.layout, notice: "restored" });
  }

  return (
    <>
      {props.home && current && order && selected !== null &&
        <WorkspaceTabs order={order} selected={selected} columns={current.columns}
          onSelect={(selectedSlot) => edit({ selectedSlot })} />}
      <details className="workspace-layout" data-home={props.home}>
        <summary>{strings.title}</summary>
        <div className="workspace-layout-body">
          <p>{current ? strings.hint : strings.restoreHint}</p>
          {current && <div className="workspace-layout-actions">
            <label htmlFor={columnsId}>{strings.columns}</label>
            <select id={columnsId} value={current.columns} onChange={(event) => edit({ columns: Number(event.target.value) })}>
              {workspaceColumns.map((value) => <option key={value} value={value}>{value}</option>)}
            </select>
          </div>}
          {order && order.length > 0 && <div className="workspace-layout-actions workspace-layout-reorder">
            <label htmlFor={slotId}>{strings.position}</label>
            <select id={slotId} data-testid="workspace-slot" value={position} onChange={(event) => edit({ selectedSlot: order[Number(event.target.value) - 1] })}>
              {order.map((slot, index) => (
                <option key={index + 1} value={index + 1}>{strings.slotOption(index + 1, slot)}</option>
              ))}
            </select>
            <button type="button" className="ghost-btn small" data-testid="workspace-earlier"
              aria-disabled={position === 1} onClick={() => moveSlot(-1)}>{strings.earlier}</button>
            <button type="button" className="ghost-btn small" data-testid="workspace-later"
              aria-disabled={position === order.length} onClick={() => moveSlot(1)}>{strings.later}</button>
          </div>}
          <div className="workspace-layout-actions">
            {current && <button type="button" className="ghost-btn small" data-testid="workspace-save" onClick={save} disabled={!order}>{strings.save}</button>}
            <button type="button" className="ghost-btn small" data-testid="workspace-restore" onClick={restore}>{strings.restore}</button>
          </div>
          {current && current.tabCount > maxWorkspaceTabs && <p>{strings.tooMany}</p>}
          <p role="status">{notice && strings[notice]}</p>
          {current && order && (
            <p className="workspace-layout-order" aria-live="polite">
              {strings.count(current)} · {strings.order}{": "}{order.length ? order.join(", ") : strings.emptyOrder}
            </p>
          )}
        </div>
      </details>
      {!props.home && props.renderGrid?.(current?.columns ?? props.defaultColumns, order)}
    </>
  );
}
