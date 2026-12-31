// Organization accounts web (RETE_WEB_ORG_ACCOUNTS): public viewer version number for this sign-in.
// Kept only in page memory, never written to any browser storage; always null for personal edition and the /ws address stays unchanged.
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
