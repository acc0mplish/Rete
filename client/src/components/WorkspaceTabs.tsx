import { useId, useRef } from "react";
import { useLang } from "../lib/i18n";
import { workspaceTabIndex } from "../lib/workspace-tabs";

type Props = {
  order: readonly number[];
  selected: number;
  columns: number;
  onSelect: (slot: number) => void;
};

export default function WorkspaceTabs({ order, selected, columns, onSelect }: Props) {
  const ko = useLang() === "ko";
  const id = useId();
  const buttons = useRef(new Map<number, HTMLButtonElement>());
  const label = (slot: number) => ko ? `${slot}번 작업 탭` : `Workspace tab ${slot}`;
  return (
    <div className="workspace-tabs">
      <div role="tablist" aria-label={ko ? "오프라인 작업 탭" : "Offline workspace tabs"}
        style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
        {order.map((slot, index) => (
          <button key={slot} ref={(button) => {
            if (button) buttons.current.set(slot, button);
            else buttons.current.delete(slot);
          }} type="button" role="tab" className="ghost-btn small"
            id={`${id}-tab-${slot}`} aria-controls={`${id}-panel-${slot}`}
            aria-selected={slot === selected} tabIndex={slot === selected ? 0 : -1}
            onClick={() => onSelect(slot)}
            onKeyDown={(event) => {
              const next = workspaceTabIndex(event.key, index, order.length);
              if (next === undefined) return;
              const nextSlot = order[next];
              if (nextSlot === undefined) return;
              event.preventDefault();
              onSelect(nextSlot);
              buttons.current.get(nextSlot)?.focus();
            }}>
            {label(slot)}
          </button>
        ))}
      </div>
      {order.map((slot) => (
        <div key={slot} role="tabpanel" id={`${id}-panel-${slot}`}
          aria-labelledby={`${id}-tab-${slot}`} hidden={slot !== selected} tabIndex={0}>
          {ko ? "연결 끊김" : "Disconnected"}
        </div>
      ))}
    </div>
  );
}
