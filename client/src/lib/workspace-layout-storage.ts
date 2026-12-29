export type WorkspaceLayout = Readonly<{ columns: number; tabCount: number }>;

type LayoutStorage = Pick<Storage, "getItem" | "setItem">;
type RestoreResult =
  | { status: "restored"; layout: WorkspaceLayout }
  | { status: "missing" | "invalid" | "unavailable" };

const key = "rete.ui.workspace-layout.v1";
export const workspaceColumns = [1, 2, 3, 4] as const;
export const maxWorkspaceTabs = 64;

function validLayout(columns: unknown, tabCount: unknown): boolean {
  return workspaceColumns.some((value) => value === columns)
    && typeof tabCount === "number" && Number.isInteger(tabCount)
    && tabCount >= 0 && tabCount <= maxWorkspaceTabs;
}

export function saveWorkspaceLayout(
  layout: WorkspaceLayout,
  storage?: LayoutStorage,
): boolean {
  const { columns, tabCount } = layout;
  if (!validLayout(columns, tabCount)) return false;
  try {
    (storage ?? globalThis.localStorage).setItem(key, JSON.stringify({ version: 1, columns, tabCount }));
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
  if (raw.length > 256) return { status: "invalid" };
  try {
    const parsed = JSON.parse(raw);
    const { version, columns, tabCount } = parsed;
    if (Object.keys(parsed).length === 3 && version === 1 && validLayout(columns, tabCount)) {
      return { status: "restored", layout: { columns, tabCount } };
    }
  } catch {
    return { status: "invalid" };
  }
  return { status: "invalid" };
}
