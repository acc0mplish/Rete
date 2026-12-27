import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { ActiveFilterKey, activeFilters } from "./activeFilters";
import "./activeFilterSummary.css";

type Props = {
  items: ReturnType<typeof activeFilters>;
  onRemove: (key: ActiveFilterKey) => void | false;
  loading: boolean;
  searchInput: RefObject<HTMLInputElement | null>;
};

function revealFocus(element: HTMLElement, center: boolean) {
  const controls = element.closest(".rete-ms-body")?.querySelector(".rete-ms-controls");
  const visibleTop = Math.max(0, controls?.getBoundingClientRect().bottom ?? 0) + 8;
  const { top, bottom } = element.getBoundingClientRect();
  if (center || top < visibleTop || bottom > window.innerHeight) {
    const offset = Math.max(0, (window.innerHeight - visibleTop - (bottom - top)) / 2);
    window.scrollBy({ top: top - visibleTop - offset, behavior: "instant" });
  }
}

export function ActiveFilterSummary({ items, onRemove, loading, searchInput }: Props) {
  const row = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<HTMLElement | null>(null);
  const [removal, setRemoval] = useState<{
    key: ActiveFilterKey;
    neighbors: ActiveFilterKey[];
  } | null>(null);

  useLayoutEffect(() => {
    if (!removal) return;
    setRemoval(null);
    if (items.some(item => item.key === removal.key)) return;

    const neighbor = removal.neighbors.find(key => items.some(item => item.key === key));
    const index = neighbor === undefined ? 0 : items.findIndex(item => item.key === neighbor);
    const target = items.length === 0 ? searchInput.current : row.current?.querySelectorAll("button")[index];
    target?.focus({ preventScroll: true });
    if (!target || document.activeElement !== target) return;
    pendingFocus.current = loading ? target : null;
    revealFocus(target, loading);
  }, [items, loading, removal, searchInput]);

  useLayoutEffect(() => {
    if (loading) return;
    const target = pendingFocus.current;
    pendingFocus.current = null;
    if (target && document.activeElement === target) revealFocus(target, false);
  }, [loading]);

  if (items.length === 0) return null;

  function remove(index: number, key: ActiveFilterKey) {
    if (onRemove(key) === false) return;
    const neighbors = [...items.slice(index + 1), ...items.slice(0, index).reverse()];
    setRemoval({ key, neighbors: neighbors.map(item => item.key) });
  }

  return (
    <div ref={row} className="rm-active-filters" data-testid="active-filters">
      <span className="rm-active-filters__count">적용 조건 {items.length}개</span>
      {items.map(({ key, label }, index) => (
        <button key={key} type="button" className="rm-active-filters__remove"
          aria-label={`${label} 해제`} data-testid={`remove-filter-${key}`}
          onClick={() => remove(index, key)}>
          <span>{label}</span>
          <span aria-hidden="true">×</span>
        </button>
      ))}
    </div>
  );
}
