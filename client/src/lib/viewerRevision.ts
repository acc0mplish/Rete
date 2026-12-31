// 组织账号网页版（RETE_WEB_ORG_ACCOUNTS）：本次登录的公开 viewer 版本号。
// 只保存在页面内存里，不写入任何浏览器存储；个人版始终为 null，/ws 地址保持原样。
const VIEWER_REVISION = /^[0-9a-f]{8,256}$/;

let current: string | null = null;

export function viewerRevision(): string | null {
  return current;
}

export function setViewerRevision(revision: string | null): void {
  current = isViewerRevision(revision) ? revision : null;
}

export function isViewerRevision(value: unknown): value is string {
  return typeof value === "string" && VIEWER_REVISION.test(value);
}
