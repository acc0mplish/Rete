export type WorkspaceLayout = Readonly<{
  columns: number;
  tabCount: number;
  order?: readonly number[];
}>;

type LayoutStorage = Pick<Storage, "getItem" | "setItem">;
type RestoreResult =
  | { status: "restored"; layout: WorkspaceLayout }
  | { status: "missing" | "invalid" | "unavailable" };

const key = "rete.ui.workspace-layout.v1";
const maxV1Length = 256;
const maxV2Length = 512;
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

export function saveWorkspaceLayout(
  layout: WorkspaceLayout,
  storage?: LayoutStorage,
): boolean {
  try {
    const { columns, tabCount, order } = layout;
    if (!validLayout(columns, tabCount)) return false;
    if (order !== undefined && Reflect.ownKeys(layout).some(
      (field) => field !== "columns" && field !== "tabCount" && field !== "order",
    )) return false;
    const validatedOrder = copyValidOrder(order, tabCount);
    if (order !== undefined && validatedOrder === undefined) return false;

    const snapshot = validatedOrder === undefined
      ? { version: 1, columns, tabCount }
      : { version: 2, columns, tabCount, order: validatedOrder };
    const raw = JSON.stringify(snapshot);
    if (raw.length > (snapshot.version === 1 ? maxV1Length : maxV2Length)) return false;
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
  if (raw.length > maxV2Length) return { status: "invalid" };
  try {
    const parsed = JSON.parse(raw);
    const { version, columns, tabCount, order } = parsed;
    if (validLayout(columns, tabCount)) {
      const fieldCount = Object.keys(parsed).length;
      if (version === 1 && fieldCount === 3 && raw.length <= maxV1Length) {
        return { status: "restored", layout: { columns, tabCount } };
      }
      if (version === 2 && fieldCount === 4) {
        const validatedOrder = copyValidOrder(order, tabCount);
        if (validatedOrder !== undefined) {
          return { status: "restored", layout: { columns, tabCount, order: validatedOrder } };
        }
      }
    }
  } catch {
    return { status: "invalid" };
  }
  return { status: "invalid" };
}
