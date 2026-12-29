import type { WorkspaceLayout } from "./workspace-layout-storage";

export function workspaceTabOrder(layout: WorkspaceLayout): readonly number[] {
  return layout.order ?? Array.from({ length: layout.tabCount }, (_, index) => index + 1);
}

export function selectedWorkspaceSlot(layout: WorkspaceLayout, order: readonly number[]): number | null {
  return layout.selectedSlot ?? order[0] ?? null;
}

export function workspaceTabIndex(key: string, index: number, count: number): number | undefined {
  switch (key) {
    case "ArrowLeft": return (index + count - 1) % count;
    case "ArrowRight": return (index + 1) % count;
    case "Home": return 0;
    case "End": return count - 1;
    default: return undefined;
  }
}
