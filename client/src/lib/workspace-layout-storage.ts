export type WorkspaceLayout = Readonly<{
  columns: number;
  tabCount: number;
  order?: readonly number[];
  selectedSlot?: number | null;
}>;

type LayoutStorage = Pick<Storage, "getItem" | "setItem">;
type RestoreResult =
  | { status: "restored"; layout: WorkspaceLayout }
  | { status: "missing" | "invalid" | "unavailable" };

const key = "rete.ui.workspace-layout.v1";
const maxV1Length = 256;
const maxOrderedLength = 512;
export const workspaceColumns = [1, 2, 3, 4] as const;
export const maxWorkspaceTabs = 64;

function validLayout(columns: unknown, tabCount: unknown): boolean {
  return workspaceColumns.some((value) => value === columns)
    && typeof tabCount === "number" && Number.isInteger(tabCount)
    && tabCount >= 0 && tabCount <= maxWorkspaceTabs;
}

function copyValidOrder(order: unknown, tabCount: number): number[] | undefined {
  if (!Array.isArray(order) || order.length !== tabCount
    || Reflect.ownKeys(order).length !== tabCount + 1) return undefined;

  const positions = new Set<number>();
  for (let index = 0; index < tabCount; index++) {
    const position: unknown = Object.getOwnPropertyDescriptor(order, index)?.value;
    if (typeof position !== "number" || !Number.isInteger(position)
      || position < 1 || position > tabCount || positions.has(position)) {
      return undefined;
    }
    positions.add(position);
  }
  return Array.from(positions);
}

function validSelection(slot: unknown, tabCount: number): boolean {
  return tabCount === 0 ? slot === null
    : typeof slot === "number" && Number.isInteger(slot) && slot >= 1 && slot <= tabCount;
}

export function saveWorkspaceLayout(
  layout: WorkspaceLayout,
  storage?: LayoutStorage,
): boolean {
  try {
    const { columns, tabCount, order, selectedSlot } = layout;
    if (!validLayout(columns, tabCount)) return false;
    if ((order !== undefined || selectedSlot !== undefined) && Reflect.ownKeys(layout).some(
      (field) => field !== "columns" && field !== "tabCount" && field !== "order" && field !== "selectedSlot",
    )) return false;
    const validatedOrder = copyValidOrder(order, tabCount);
    if (order !== undefined && validatedOrder === undefined) return false;

    if (selectedSlot !== undefined && (validatedOrder === undefined || !validSelection(selectedSlot, tabCount))) {
      return false;
    }
    const snapshot = validatedOrder === undefined
      ? { version: 1, columns, tabCount }
      : selectedSlot === undefined
        ? { version: 2, columns, tabCount, order: validatedOrder }
        : { version: 3, columns, tabCount, order: validatedOrder, selectedSlot };
    const raw = JSON.stringify(snapshot);
    if (raw.length > (snapshot.version === 1 ? maxV1Length : maxOrderedLength)) return false;
    (storage ?? globalThis.localStorage).setItem(key, raw);
    return true;
  } catch {
    return false;
  }
}

export function restoreWorkspaceLayout(storage?: LayoutStorage): RestoreResult {
  let raw: string | null;
  try {
    raw = (storage ?? globalThis.localStorage).getItem(key);
  } catch {
    return { status: "unavailable" };
  }
  if (raw === null) return { status: "missing" };
  if (raw.length > maxOrderedLength) return { status: "invalid" };
  try {
    const parsed = JSON.parse(raw);
    const { version, columns, tabCount, order, selectedSlot } = parsed;
    if (validLayout(columns, tabCount)) {
      const fieldCount = Object.keys(parsed).length;
      if (version === 1 && fieldCount === 3 && raw.length <= maxV1Length) {
        return { status: "restored", layout: { columns, tabCount } };
      }
      if ((version === 2 && fieldCount === 4) || (version === 3 && fieldCount === 5)) {
        const validatedOrder = copyValidOrder(order, tabCount);
        if (validatedOrder !== undefined) {
          const layout = { columns, tabCount, order: validatedOrder };
          if (version === 2) return { status: "restored", layout };
          if (validSelection(selectedSlot, tabCount)) {
            return { status: "restored", layout: { ...layout, selectedSlot } };
          }
        }
      }
    }
  } catch {
    return { status: "invalid" };
  }
  return { status: "invalid" };
}
