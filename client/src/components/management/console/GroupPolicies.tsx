import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConsoleApi, ConsoleError } from "./consoleApi.tsx";
import "./groupPolicies.css";

type PolicyMode = "enforce" | "recommend";
type PolicyAction = "deny" | "approval_required" | "allow";
type PolicyModule = "terminal" | "clipboard.text-image";

type PolicyDelivery = {
  pending: number;
  received: number;
  applied: number;
  rejected: number;
  unverified: number;
};

type PolicyItem = {
  id: string;
  title: string;
  module: string;
  action: string;
  groupId: string | null;
  mode: PolicyMode;
  enabled: boolean;
  version: number;
  updatedAt: number;
  targets: number;
  compliant: number;
  unknown: number;
  delivery: PolicyDelivery;
  source: string;
  versions: number[];
};

type PolicyGroup = { id: string; label: string; siteId: string };
type PolicyListResponse = { items: PolicyItem[]; groups: PolicyGroup[] };

type PreviewPayload = {
  id: string | null;
  title: string;
  module: PolicyModule;
  action: PolicyAction;
  groupId: string | null;
  mode: PolicyMode;
  enabled: boolean;
  version: number;
};

type PolicyPreviewResult = {
  digest: string;
  targets: number;
  conflicts: string[];
  different: number;
  unknown: number;
};

type PolicyDraft = {
  id: string | null;
  title: string;
  module: string;
  action: string;
  groupId: string | null;
  mode: string;
  enabled: boolean;
  version: number;
};

type PreviewSnapshot = {
  payload: PreviewPayload;
  signature: string;
  result: PolicyPreviewResult;
  baseVersion: number;
};

type EditorState = {
  original: PolicyItem | null;
  draft: PolicyDraft;
  preview: PreviewSnapshot | null;
  previewStatus: "idle" | "loading" | "ready" | "error";
  previewError: string;
  confirmed: boolean;
  saveState: "idle" | "saving" | "error";
  saveError: string;
};

type RollbackPreviewSnapshot = {
  key: string;
  result: PolicyPreviewResult;
  previewedAt: number;
};

type RollbackState = {
  itemId: string;
  title: string;
  currentVersion: number;
  targetVersion: number;
  confirmed: boolean;
  preview: RollbackPreviewSnapshot | null;
  previewStatus: "idle" | "loading" | "ready" | "error";
  previewError: string;
  state: "idle" | "saving" | "error";
  error: string;
};

const MODULES: PolicyModule[] = ["terminal", "clipboard.text-image"];
const ACTIONS: PolicyAction[] = ["deny", "approval_required", "allow"];
const MODES: PolicyMode[] = ["enforce", "recommend"];
const DELIVERY_KEYS: Array<keyof PolicyDelivery> = [
  "pending",
  "received",
  "applied",
  "rejected",
  "unverified",
];
const ROLLBACK_PREVIEW_TTL_MS = 5 * 60 * 1000;

function makeRollbackPreviewKey(itemId: string, version: number, targetVersion: number): string {
  return `${itemId}:${version}:${targetVersion}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isSafeCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseDelivery(value: unknown, targets: number): PolicyDelivery | null {
  if (value === undefined) {
    const unverified = isSafeCount(targets) ? targets : 0;
    return { pending: 0, received: 0, applied: 0, rejected: 0, unverified };
  }
  if (!isRecord(value)) return null;
  const counts: Partial<Record<keyof PolicyDelivery, number>> = {};
  let sum = 0;
  for (const key of DELIVERY_KEYS) {
    const raw = value[key];
    if (!isSafeCount(raw)) return null;
    counts[key] = raw;
    sum += raw;
    if (!Number.isSafeInteger(sum)) return null;
  }
  if (!isSafeCount(targets) || sum !== targets) return null;
  return {
    pending: counts.pending as number,
    received: counts.received as number,
    applied: counts.applied as number,
    rejected: counts.rejected as number,
    unverified: counts.unverified as number,
  };
}

function isModule(value: unknown): value is PolicyModule {
  return value === "terminal" || value === "clipboard.text-image";
}

function isAction(value: unknown): value is PolicyAction {
  return value === "deny" || value === "approval_required" || value === "allow";
}

function isMode(value: unknown): value is PolicyMode {
  return value === "enforce" || value === "recommend";
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

function isUnsupportedError(error: unknown): boolean {
  if (!(error instanceof ConsoleError)) return false;
  const code = String(error.code ?? "").toLowerCase();
  return (
    error.status === 404 ||
    error.status === 405 ||
    error.status === 501 ||
    code.includes("unsupported") ||
    code.includes("not_implemented")
  );
}

function describeError(error: unknown, ko: boolean, fallback: string): string {
  if (error instanceof ConsoleError) {
    const code = String(error.code ?? "").toLowerCase();
    if (
      error.status === 404 ||
      error.status === 405 ||
      error.status === 501 ||
      code.includes("unsupported") ||
      code.includes("not_implemented")
    ) {
      return ko
        ? "이 서버는 요청한 정책 기능을 지원하지 않습니다."
        : "This server does not support the requested policy feature.";
    }
    if (
      error.status === 409 ||
      code.includes("conflict") ||
      code.includes("stale") ||
      code.includes("revision")
    ) {
      return ko
        ? "서버의 정책이 변경되었거나 충돌했습니다. 목록을 다시 불러온 뒤 다시 미리보기하세요."
        : "The policy changed on the server or conflicts with current state. Reload the list and preview again.";
    }
  }
  if (error instanceof Error && error.message) return error.message;
  if (error instanceof ConsoleError && error.code) return `${fallback} (${error.code})`;
  return fallback;
}

function parseList(value: unknown): PolicyListResponse | null {
  if (!isRecord(value) || !Array.isArray(value.items) || !Array.isArray(value.groups)) {
    return null;
  }
  const items: PolicyItem[] = [];
  for (const entry of value.items) {
    if (!isRecord(entry)) return null;
    const { id, title, module, action, mode, enabled, version, updatedAt, targets, compliant, source } =
      entry;
    const groupId = entry.groupId;
    const unknownCount = entry.unknown;
    if (
      typeof id !== "string" ||
      typeof title !== "string" ||
      typeof module !== "string" ||
      typeof action !== "string" ||
      (groupId !== null && typeof groupId !== "string") ||
      !isMode(mode) ||
      typeof enabled !== "boolean" ||
      !isNumber(version) ||
      !isNumber(updatedAt) ||
      !isNumber(targets) ||
      !isNumber(compliant) ||
      !isNumber(unknownCount) ||
      typeof source !== "string"
    ) {
      return null;
    }
    const delivery = parseDelivery(entry.delivery, targets);
    if (!delivery) return null;
    const rawVersions = entry.versions === undefined ? [] : entry.versions;
    if (!Array.isArray(rawVersions)) return null;
    const versions: number[] = [];
    for (const entryVersion of rawVersions) {
      if (!isNumber(entryVersion)) return null;
      versions.push(entryVersion);
    }
    items.push({
      id,
      title,
      module,
      action,
      groupId,
      mode,
      enabled,
      version,
      updatedAt,
      targets,
      compliant,
      unknown: unknownCount,
      delivery,
      source,
      versions,
    });
  }
  const groups: PolicyGroup[] = [];
  for (const entry of value.groups) {
    if (!isRecord(entry)) return null;
    const { id, label, siteId } = entry;
    if (typeof id !== "string" || typeof label !== "string" || typeof siteId !== "string") {
      return null;
    }
    groups.push({ id, label, siteId });
  }
  return { items, groups };
}

function parsePreview(value: unknown): PolicyPreviewResult | null {
  if (!isRecord(value)) return null;
  const { digest, targets, conflicts, different, unknown } = value;
  if (
    typeof digest !== "string" ||
    !digest ||
    !isNumber(targets) ||
    !isNumber(different) ||
    !isNumber(unknown) ||
    !Array.isArray(conflicts) ||
    !conflicts.every((entry) => typeof entry === "string")
  ) {
    return null;
  }
  return { digest, targets, conflicts: conflicts as string[], different, unknown };
}

function buildPayload(draft: PolicyDraft): PreviewPayload | null {
  const title = draft.title.trim();
  const module = draft.module;
  const action = draft.action;
  const mode = draft.mode;
  if (!title || !isModule(module) || !isAction(action) || !isMode(mode)) {
    return null;
  }
  return {
    id: draft.id,
    title,
    module,
    action,
    groupId: draft.groupId,
    mode,
    enabled: draft.enabled,
    version: draft.version,
  };
}

function draftSignature(draft: PolicyDraft): string {
  const payload = buildPayload(draft);
  return payload ? JSON.stringify(payload) : "";
}

function makeDraft(item: PolicyItem | null, enabledOverride?: boolean): PolicyDraft {
  if (!item) {
    return {
      id: null,
      title: "",
      module: "terminal",
      action: "deny",
      groupId: null,
      mode: "enforce",
      enabled: true,
      version: 0,
    };
  }
  return {
    id: item.id,
    title: item.title,
    module: item.module,
    action: item.action,
    groupId: item.groupId,
    mode: item.mode,
    enabled: enabledOverride ?? item.enabled,
    version: item.version,
  };
}

export function GroupPolicies({ ko, onRefresh }: { ko: boolean; onRefresh: () => void }) {
  const api = useConsoleApi();
  const l = (en: string, kr: string): string => (ko ? kr : en);

  const [items, setItems] = useState<PolicyItem[]>([]);
  const [groups, setGroups] = useState<PolicyGroup[]>([]);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error" | "unsupported">(
    "loading",
  );
  const [loadError, setLoadError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [rollback, setRollback] = useState<RollbackState | null>(null);
  const [rollbackNow, setRollbackNow] = useState(() => Date.now());

  const mountedRef = useRef(true);
  const hasReadyRef = useRef(false);
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const previewSeqRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);
  const editorSessionRef = useRef(0);
  const publishSeqRef = useRef(0);
  const rollbackSeqRef = useRef(0);
  const rollbackSessionRef = useRef(0);
  const rollbackPreviewSeqRef = useRef(0);
  const rollbackPreviewAbortRef = useRef<AbortController | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  const groupById = useMemo(
    () => new Map<string, PolicyGroup>(groups.map((group) => [group.id, group] as const)),
    [groups],
  );
  const activeCount = useMemo(() => items.filter((item) => item.enabled).length, [items]);
  const dateFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(ko ? "ko-KR" : "en-US", {
        year: "numeric",
        month: "short",
        day: "numeric",
      }),
    [ko],
  );

  const applyListResult = useCallback((parsed: PolicyListResponse) => {
    hasReadyRef.current = true;
    setItems(parsed.items);
    setGroups(parsed.groups);
    setLoadState("ready");
    setLoadError("");
    setRefreshError("");
    setEditor((current) => {
      if (!current || !current.confirmed) return current;
      if (current.draft.id === null || !current.preview) return current;
      const live = parsed.items.find((item) => item.id === current.draft.id) ?? null;
      const stillValid = Boolean(
        live &&
          live.version === current.draft.version &&
          current.preview.baseVersion === current.draft.version,
      );
      return stillValid ? current : { ...current, confirmed: false };
    });
  }, []);

  function invalidatePendingListLoad() {
    loadSeqRef.current += 1;
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    setRefreshing(false);
  }

  const loadList = useCallback(
    async (options?: { silent?: boolean }) => {
      const silent = options?.silent ?? hasReadyRef.current;
      const seq = ++loadSeqRef.current;
      loadAbortRef.current?.abort();
      const controller = new AbortController();
      loadAbortRef.current = controller;
      if (silent) {
        setRefreshing(true);
        setRefreshError("");
      } else {
        setLoadState("loading");
        setLoadError("");
        setRefreshError("");
        setRefreshing(false);
      }
      try {
        const raw = await api<PolicyListResponse>("policy.list", {}, controller.signal);
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        const parsed = parseList(raw);
        if (!parsed) {
          const message = ko
            ? "서버가 올바르지 않은 정책 목록을 반환했습니다."
            : "The server returned an invalid policy list.";
          if (silent) {
            setRefreshError(message);
          } else {
            setLoadError(message);
            setLoadState("error");
          }
          return;
        }
        applyListResult(parsed);
      } catch (err) {
        if (!mountedRef.current || seq !== loadSeqRef.current || isAbortError(err)) return;
        const message = describeError(
          err,
          ko,
          ko ? "정책을 불러오지 못했습니다." : "Could not load policies.",
        );
        if (silent) {
          setRefreshError(message);
        } else {
          if (isUnsupportedError(err)) {
            setLoadState("unsupported");
          } else {
            setLoadState("error");
          }
          setLoadError(message);
        }
      } finally {
        if (loadAbortRef.current === controller) {
          loadAbortRef.current = null;
          if (silent) setRefreshing(false);
        }
      }
    },
    [api, ko, applyListResult],
  );

  const editorSaving = editor?.saveState === "saving";
  const rollbackSaving = rollback?.state === "saving";
  const modalKind: "none" | "editor" | "rollback" = editor
    ? "editor"
    : rollback
      ? "rollback"
      : "none";
  const editorPreview = editor?.preview ?? null;
  const editorDraftId = editor?.draft.id ?? null;
  const liveEditorItem =
    editorDraftId !== null
      ? (items.find((item) => item.id === editorDraftId) ?? null)
      : null;
  const editorDeliveryItem =
    editor && editor.original ? (liveEditorItem ?? editor.original) : null;
  const editorEdited = editor
    ? !editorPreview || draftSignature(editor.draft) !== editorPreview.signature
    : false;
  const editorStale = editor
    ? editor.draft.id !== null &&
      (!liveEditorItem ||
        liveEditorItem.version !== editor.draft.version ||
        (editorPreview !== null && editorPreview.baseVersion !== editor.draft.version))
    : false;
  const editorConflicts = editorPreview?.result.conflicts ?? [];
  const editorScopeUnchanged = Boolean(
    editor?.original &&
      editor.draft.module === editor.original.module &&
      editor.draft.action === editor.original.action &&
      editor.draft.mode === editor.original.mode &&
      editor.draft.groupId === editor.original.groupId,
  );
  const editorDeactivation = Boolean(
    editor &&
      editor.original &&
      editor.original.enabled &&
      !editor.draft.enabled &&
      editorScopeUnchanged,
  );
  const editorTargetsEmpty = editorPreview
    ? !Number.isFinite(editorPreview.result.targets) || editorPreview.result.targets <= 0
    : false;
  const editorNoTargets = editorTargetsEmpty && !editorDeactivation;
  const canConfirmEditor = Boolean(
    editor &&
      editorPreview &&
      editor.previewStatus === "ready" &&
      !editorEdited &&
      !editorStale &&
      editorConflicts.length === 0 &&
      !editorNoTargets,
  );
  const canPublish = Boolean(canConfirmEditor && editor?.confirmed && !editorSaving);
  const rollbackItemId = rollback?.itemId ?? null;
  const rollbackLive =
    rollbackItemId !== null
      ? (items.find((item) => item.id === rollbackItemId) ?? null)
      : null;
  const rollbackStale = rollback
    ? !rollbackLive ||
      rollbackLive.version !== rollback.currentVersion ||
      rollbackLive.version === rollback.targetVersion
    : false;
  const rollbackPreview = rollback?.preview ?? null;
  const rollbackPreviewStatus = rollback?.previewStatus ?? "idle";
  const rollbackPreviewKeyValue = rollbackPreview?.key ?? "";
  const rollbackPreviewedAt = rollbackPreview?.previewedAt ?? 0;
  const rollbackExpectedPreviewKey = rollback
    ? makeRollbackPreviewKey(rollback.itemId, rollback.currentVersion, rollback.targetVersion)
    : "";
  const rollbackConflicts = rollbackPreview?.result.conflicts ?? [];
  const rollbackPreviewExpired = Boolean(
    rollbackPreview && rollbackNow - rollbackPreview.previewedAt >= ROLLBACK_PREVIEW_TTL_MS,
  );
  const rollbackPreviewReady = Boolean(
    rollback &&
      rollbackPreviewStatus === "ready" &&
      rollbackPreview &&
      rollbackPreview.key === rollbackExpectedPreviewKey &&
      rollbackPreview.result.digest.length > 0 &&
      rollbackConflicts.length === 0 &&
      !rollbackPreviewExpired &&
      !rollbackStale,
  );
  const canConfirmRollback = Boolean(
    rollback &&
      rollback.confirmed &&
      rollback.state !== "saving" &&
      rollbackPreviewReady,
  );
  const historyOriginal = editor?.original ?? null;
  const historyVersions = historyOriginal
    ? Array.from(new Set([...historyOriginal.versions, historyOriginal.version])).sort(
        (a, b) => b - a,
      )
    : [];

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadAbortRef.current?.abort();
      previewAbortRef.current?.abort();
      rollbackPreviewAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (rollbackPreviewStatus !== "ready" || !rollbackPreviewKeyValue || !rollbackPreviewedAt) {
      return;
    }
    const now = Date.now();
    setRollbackNow(now);
    const remaining = rollbackPreviewedAt + ROLLBACK_PREVIEW_TTL_MS - now;
    if (remaining <= 0) return;
    const timer = setTimeout(() => setRollbackNow(Date.now()), remaining + 50);
    return () => clearTimeout(timer);
  }, [rollbackPreviewStatus, rollbackPreviewKeyValue, rollbackPreviewedAt]);

  useEffect(() => {
    if (!rollbackStale) return;
    rollbackPreviewAbortRef.current?.abort();
    rollbackPreviewAbortRef.current = null;
    rollbackPreviewSeqRef.current += 1;
    setRollback((current) =>
      current && (current.preview !== null || current.previewStatus !== "idle")
        ? {
            ...current,
            preview: null,
            previewStatus: "idle",
            previewError: "",
            confirmed: false,
          }
        : current,
    );
  }, [rollbackStale, rollbackItemId, rollbackPreviewStatus]);

  useEffect(() => {
    if (modalKind === "none") return;
    const root = dialogRef.current;
    if (!root) return;
    const target = root.querySelector<HTMLElement>("[data-autofocus]") ?? root;
    target.focus({ preventScroll: true });
  }, [modalKind]);

  useEffect(() => {
    if (modalKind === "none") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (editorSaving || rollbackSaving) return;
        event.preventDefault();
        if (modalKind === "editor") closeEditor();
        else closeRollback();
        return;
      }
      if (event.key !== "Tab") return;
      const root = dialogRef.current;
      if (!root) return;
      const focusable = Array.from(
        root.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
        ),
      );
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) {
        event.preventDefault();
        root.focus();
        return;
      }
      const active = document.activeElement;
      if (!root.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (active === root) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [modalKind, editorSaving, rollbackSaving]);

  function captureFocus() {
    if (document.activeElement instanceof HTMLElement) {
      previousFocusRef.current = document.activeElement;
    }
  }

  function restoreFocus() {
    const target = previousFocusRef.current;
    previousFocusRef.current = null;
    if (target && target.isConnected) target.focus({ preventScroll: true });
  }

  function closeEditor(restore = true) {
    editorSessionRef.current += 1;
    previewSeqRef.current += 1;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    setEditor(null);
    if (restore) restoreFocus();
  }

  function closeRollback(restore = true) {
    rollbackSeqRef.current += 1;
    rollbackSessionRef.current += 1;
    rollbackPreviewSeqRef.current += 1;
    rollbackPreviewAbortRef.current?.abort();
    rollbackPreviewAbortRef.current = null;
    setRollback(null);
    if (restore) restoreFocus();
  }

  function formatDate(value: number): string {
    if (!Number.isFinite(value)) return "—";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "—" : dateFormatter.format(date);
  }

  function moduleLabel(value: string): string {
    if (value === "terminal") return l("Terminal", "터미널");
    if (value === "clipboard.text-image") return l("Clipboard (text & image)", "클립보드(텍스트·이미지)");
    return `${value} (${l("unsupported", "지원 안 됨")})`;
  }

  function actionLabel(value: string): string {
    if (value === "deny") return l("Block", "차단");
    if (value === "approval_required") return l("Approval required", "승인 필요");
    if (value === "allow") return l("Allow", "허용");
    return `${value} (${l("unsupported", "지원 안 됨")})`;
  }

  function modeLabel(value: string): string {
    if (value === "enforce") return l("Enforced", "강제");
    if (value === "recommend") return l("Recommended", "권고");
    return `${value} (${l("unsupported", "지원 안 됨")})`;
  }

  function deliveryLabel(key: keyof PolicyDelivery): string {
    if (key === "pending") return l("Pending", "대기");
    if (key === "received") return l("Received", "수신");
    if (key === "applied") return l("Applied", "적용");
    if (key === "rejected") return l("Rejected", "거부");
    return l("Unverified", "미확인");
  }

  function deliveryAriaLabel(delivery: PolicyDelivery, targets: number): string {
    return l(
      `Delivery for ${targets} targets: ${delivery.pending} pending, ${delivery.received} received (receipt only), ${delivery.applied} applied (device-reported), ${delivery.rejected} rejected, ${delivery.unverified} unverified. Received is a receipt only; applied is reported by devices; compliance observations are separate.`,
      `대상 ${targets}대 전달: 대기 ${delivery.pending}, 수신 ${delivery.received}(접수만), 적용 ${delivery.applied}(기기 보고), 거부 ${delivery.rejected}, 미확인 ${delivery.unverified}. 수신은 접수만을 뜻하며 적용은 기기 보고입니다. 준수 관측치는 별도입니다.`,
    );
  }

  function renderDeliveryCounts(delivery: PolicyDelivery, targets: number) {
    return (
      <div
        className="gp-delivery"
        role="group"
        aria-label={deliveryAriaLabel(delivery, targets)}
      >
        <span className="gp-delivery-heading">{l("Delivery", "전달")}</span>
        <span className="gp-delivery-grid">
          {DELIVERY_KEYS.map((key) => (
            <span className="gp-delivery-stat" key={key}>
              <span className="gp-delivery-label">{deliveryLabel(key)}</span>
              <span className="gp-delivery-value">{delivery[key]}</span>
            </span>
          ))}
        </span>
        <span className="gp-delivery-note">
          {l(
            "Received = receipt only · Applied = device-reported · Compliance is separate",
            "수신 = 접수만 · 적용 = 기기 보고 · 준수 수치는 별도",
          )}
        </span>
      </div>
    );
  }

  function groupLabel(groupId: string | null): string {
    if (!groupId) return l("All groups", "모든 그룹");
    const group = groupById.get(groupId);
    if (!group) return groupId;
    return group.siteId ? `${group.siteId} · ${group.label}` : group.label;
  }

  function compareRows(policy: {
    title: string;
    module: string;
    action: string;
    groupId: string | null;
    mode: string;
    enabled: boolean;
  }): Array<[string, string]> {
    return [
      [l("Title", "제목"), policy.title.trim() || "—"],
      [l("Module", "모듈"), moduleLabel(policy.module)],
      [l("Action", "작업"), actionLabel(policy.action)],
      [l("Scope", "범위"), groupLabel(policy.groupId)],
      [l("Mode", "모드"), modeLabel(policy.mode)],
      [l("State", "상태"), policy.enabled ? l("Enabled", "활성") : l("Inactive", "비활성")],
    ];
  }

  function updateDraft(patch: Partial<PolicyDraft>) {
    if (editorSaving) return;
    previewSeqRef.current += 1;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    setEditor((current) => {
      if (!current) return current;
      const draft = { ...current.draft, ...patch };
      const signature = draftSignature(draft);
      const keep = current.preview !== null && current.preview.signature === signature;
      return {
        ...current,
        draft,
        preview: keep ? current.preview : null,
        previewStatus: keep ? "ready" : "idle",
        previewError: "",
        confirmed: keep ? current.confirmed : false,
        saveError: "",
        saveState: current.saveState === "saving" ? "saving" : "idle",
      };
    });
  }

  function requestPreview(draft: PolicyDraft, session: number) {
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    const seq = ++previewSeqRef.current;
    const payload = buildPayload(draft);
    if (!payload) {
      const message = l(
        "Enter a title and choose a supported module, action, and mode.",
        "제목을 입력하고 지원되는 모듈, 작업, 모드를 선택하세요.",
      );
      setEditor((current) =>
        current
          ? {
              ...current,
              preview: null,
              previewStatus: "error",
              previewError: message,
              confirmed: false,
              saveError: "",
              saveState: "idle",
            }
          : current,
      );
      return;
    }
    const controller = new AbortController();
    previewAbortRef.current = controller;
    const signature = JSON.stringify(payload);
    setEditor((current) =>
      current
        ? {
            ...current,
            preview: null,
            previewStatus: "loading",
            previewError: "",
            confirmed: false,
            saveError: "",
            saveState: "idle",
          }
        : current,
    );
    void (async () => {
      try {
        const raw = await api<PolicyPreviewResult>(
          "policy.preview",
          { ...payload },
          controller.signal,
        );
        if (
          !mountedRef.current ||
          seq !== previewSeqRef.current ||
          session !== editorSessionRef.current
        ) {
          return;
        }
        const result = parsePreview(raw);
        if (!result) {
          setEditor((current) =>
            current
              ? {
                  ...current,
                  preview: null,
                  previewStatus: "error",
                  previewError: l(
                    "The server returned an invalid preview.",
                    "서버가 올바르지 않은 미리보기 응답을 반환했습니다.",
                  ),
                  confirmed: false,
                }
              : current,
          );
          return;
        }
        setEditor((current) => {
          if (!current || draftSignature(current.draft) !== signature) return current;
          return {
            ...current,
            preview: { payload, signature, result, baseVersion: draft.version },
            previewStatus: "ready",
            previewError: "",
            confirmed: false,
          };
        });
      } catch (err) {
        if (
          !mountedRef.current ||
          seq !== previewSeqRef.current ||
          session !== editorSessionRef.current ||
          isAbortError(err)
        ) {
          return;
        }
        setEditor((current) =>
          current
            ? {
                ...current,
                preview: null,
                previewStatus: "error",
                previewError: describeError(
                  err,
                  ko,
                  l("Preview failed.", "미리보기에 실패했습니다."),
                ),
                confirmed: false,
              }
            : current,
        );
      } finally {
        if (previewAbortRef.current === controller) previewAbortRef.current = null;
      }
    })();
  }

  function openCreate() {
    captureFocus();
    editorSessionRef.current += 1;
    previewSeqRef.current += 1;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    setRollback(null);
    setNotice(null);
    setEditor({
      original: null,
      draft: makeDraft(null),
      preview: null,
      previewStatus: "idle",
      previewError: "",
      confirmed: false,
      saveState: "idle",
      saveError: "",
    });
  }

  function openPolicy(item: PolicyItem, toggle = false) {
    const editable = isModule(item.module) && isAction(item.action) && isMode(item.mode);
    if (toggle && !editable) return;
    captureFocus();
    const session = ++editorSessionRef.current;
    previewSeqRef.current += 1;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    setRollback(null);
    setNotice(null);
    const draft = makeDraft(item, toggle ? !item.enabled : undefined);
    setEditor({
      original: item,
      draft,
      preview: null,
      previewStatus: toggle ? "loading" : "idle",
      previewError: "",
      confirmed: false,
      saveState: "idle",
      saveError: "",
    });
    if (toggle) requestPreview(draft, session);
  }

  function requestRollbackPreview(
    itemId: string,
    currentVersion: number,
    targetVersion: number,
    session: number,
  ) {
    rollbackPreviewAbortRef.current?.abort();
    rollbackPreviewAbortRef.current = null;
    const seq = ++rollbackPreviewSeqRef.current;
    const controller = new AbortController();
    rollbackPreviewAbortRef.current = controller;
    setRollback((current) =>
      current &&
      current.itemId === itemId &&
      current.currentVersion === currentVersion &&
      current.targetVersion === targetVersion
        ? {
            ...current,
            preview: null,
            previewStatus: "loading",
            previewError: "",
            confirmed: false,
            state: "idle",
            error: "",
          }
        : current,
    );
    void (async () => {
      try {
        const raw = await api<PolicyPreviewResult>(
          "policy.preview-rollback",
          { id: itemId, version: currentVersion, targetVersion },
          controller.signal,
        );
        if (
          !mountedRef.current ||
          seq !== rollbackPreviewSeqRef.current ||
          session !== rollbackSessionRef.current
        ) {
          return;
        }
        const result = parsePreview(raw);
        if (!result) {
          setRollback((current) =>
            current &&
            current.itemId === itemId &&
            current.currentVersion === currentVersion &&
            current.targetVersion === targetVersion
              ? {
                  ...current,
                  preview: null,
                  previewStatus: "error",
                  previewError: l(
                    "The server returned an invalid rollback preview.",
                    "서버가 올바르지 않은 롤백 미리보기 응답을 반환했습니다.",
                  ),
                  confirmed: false,
                }
              : current,
          );
          return;
        }
        const previewedAt = Date.now();
        const key = makeRollbackPreviewKey(itemId, currentVersion, targetVersion);
        setRollback((current) => {
          if (
            !current ||
            current.itemId !== itemId ||
            current.currentVersion !== currentVersion ||
            current.targetVersion !== targetVersion
          ) {
            return current;
          }
          return {
            ...current,
            preview: { key, result, previewedAt },
            previewStatus: "ready",
            previewError: "",
            confirmed: false,
          };
        });
      } catch (err) {
        if (
          !mountedRef.current ||
          seq !== rollbackPreviewSeqRef.current ||
          session !== rollbackSessionRef.current ||
          isAbortError(err)
        ) {
          return;
        }
        setRollback((current) =>
          current &&
          current.itemId === itemId &&
          current.currentVersion === currentVersion &&
          current.targetVersion === targetVersion
            ? {
                ...current,
                preview: null,
                previewStatus: "error",
                previewError: describeError(
                  err,
                  ko,
                  l("Rollback preview failed.", "롤백 미리보기에 실패했습니다."),
                ),
                confirmed: false,
              }
            : current,
        );
      } finally {
        if (rollbackPreviewAbortRef.current === controller) rollbackPreviewAbortRef.current = null;
      }
    })();
  }

  function openRollback(item: PolicyItem, targetVersion: number) {
    const live = items.find((entry) => entry.id === item.id) ?? null;
    if (!live || live.version === targetVersion) return;
    if (!editor) captureFocus();
    closeEditor(false);
    rollbackSeqRef.current += 1;
    rollbackPreviewSeqRef.current += 1;
    rollbackPreviewAbortRef.current?.abort();
    rollbackPreviewAbortRef.current = null;
    const session = ++rollbackSessionRef.current;
    setNotice(null);
    setRollback({
      itemId: item.id,
      title: item.title,
      currentVersion: live.version,
      targetVersion,
      confirmed: false,
      preview: null,
      previewStatus: "loading",
      previewError: "",
      state: "idle",
      error: "",
    });
    requestRollbackPreview(item.id, live.version, targetVersion, session);
  }

  async function publish() {
    if (!editor || !editorPreview || !canPublish) return;
    const signature = draftSignature(editor.draft);
    if (!signature || signature !== editorPreview.signature) return;
    if (editor.draft.id !== null) {
      const live = items.find((item) => item.id === editor.draft.id) ?? null;
      if (
        !live ||
        live.version !== editor.draft.version ||
        editorPreview.baseVersion !== editor.draft.version
      ) {
        return;
      }
    }
    const seq = ++publishSeqRef.current;
    setEditor((current) =>
      current ? { ...current, saveState: "saving", saveError: "" } : current,
    );
    try {
      const raw = await api<PolicyListResponse>("policy.publish", {
        ...editorPreview.payload,
        digest: editorPreview.result.digest,
      });
      if (!mountedRef.current || seq !== publishSeqRef.current) return;
      const parsed = parseList(raw);
      if (!parsed) {
        setEditor((current) =>
          current
            ? {
                ...current,
                saveState: "error",
                saveError: l(
                  "The server returned an invalid policy list.",
                  "서버가 올바르지 않은 정책 목록을 반환했습니다.",
                ),
              }
            : current,
        );
        return;
      }
      invalidatePendingListLoad();
      applyListResult(parsed);
      closeEditor();
      setNotice(
        l(
          "Policy published. Delivery counts show receipt progress; compliance counts reflect received device reports.",
          "정책을 게시했습니다. 전달 수치는 접수 진행 상황을, 준수 수치는 수신된 기기 보고를 반영합니다.",
        ),
      );
      onRefresh();
    } catch (err) {
      if (!mountedRef.current || seq !== publishSeqRef.current) return;
      setEditor((current) =>
        current
          ? {
              ...current,
              saveState: "error",
              saveError: describeError(
                err,
                ko,
                l("Publishing failed.", "게시하지 못했습니다."),
              ),
            }
          : current,
      );
    }
  }

  async function confirmRollback() {
    if (
      !rollback ||
      rollback.state === "saving" ||
      !rollback.confirmed ||
      rollbackStale ||
      !rollbackPreviewReady ||
      !rollbackPreview ||
      rollback.previewStatus !== "ready"
    ) {
      return;
    }
    const now = Date.now();
    if (now - rollbackPreview.previewedAt >= ROLLBACK_PREVIEW_TTL_MS) {
      setRollbackNow(now);
      return;
    }
    const { itemId, currentVersion, targetVersion } = rollback;
    if (rollbackPreview.key !== makeRollbackPreviewKey(itemId, currentVersion, targetVersion)) {
      return;
    }
    const digest = rollbackPreview.result.digest;
    if (!digest || rollbackPreview.result.conflicts.length > 0) return;
    const live = items.find((entry) => entry.id === itemId) ?? null;
    if (!live || live.version !== currentVersion || live.version === targetVersion) return;
    const seq = ++rollbackSeqRef.current;
    rollbackPreviewAbortRef.current?.abort();
    rollbackPreviewAbortRef.current = null;
    setRollback((current) =>
      current ? { ...current, state: "saving", error: "" } : current,
    );
    try {
      const raw = await api<PolicyListResponse>("policy.rollback", {
        id: itemId,
        version: currentVersion,
        targetVersion,
        digest,
      });
      if (!mountedRef.current || seq !== rollbackSeqRef.current) return;
      const parsed = parseList(raw);
      if (!parsed) {
        setRollback((current) =>
          current
            ? {
                ...current,
                state: "error",
                error: l(
                  "The server returned an invalid policy list.",
                  "서버가 올바르지 않은 정책 목록을 반환했습니다.",
                ),
              }
            : current,
        );
        return;
      }
      invalidatePendingListLoad();
      applyListResult(parsed);
      const updated = parsed.items.find((item) => item.id === itemId);
      closeRollback();
      setNotice(
        updated
          ? l(
              `Rolled back to v${targetVersion}. Active version is now v${updated.version}; delivery counts show receipt progress and compliance reflects device reports.`,
              `v${targetVersion}로 롤백했습니다. 현재 활성 버전은 v${updated.version}이며 전달 수치는 접수 진행 상황을, 준수 수치는 기기 보고를 반영합니다.`,
            )
          : l(
              `Rolled back to v${targetVersion}. Delivery counts show receipt progress and compliance reflects device reports.`,
              `v${targetVersion}로 롤백했습니다. 전달 수치는 접수 진행 상황을, 준수 수치는 기기 보고를 반영합니다.`,
            ),
      );
      onRefresh();
    } catch (err) {
      if (!mountedRef.current || seq !== rollbackSeqRef.current) return;
      setRollback((current) =>
        current
          ? {
              ...current,
              state: "error",
              error: describeError(
                err,
                ko,
                l("Rollback failed.", "롤백하지 못했습니다."),
              ),
            }
          : current,
      );
    }
  }

  return (
    <section className="gp-section" aria-labelledby="gp-heading">
      <header className="gp-header">
        <h1 id="gp-heading" className="gp-title">
          {l("Groups & security policies", "그룹 및 보안 정책")}
        </h1>
      </header>
      <div className="gp-toolbar">
        <p className="gp-description">
          {l(
            "Review and publish policies applied to groups and devices.",
            "그룹과 기기에 적용되는 정책을 검토하고 게시합니다.",
          )}
        </p>
        <div className="gp-toolbar-actions">
          {loadState === "ready" && (
            <span className="gp-active-count">
              {l(`${activeCount} active`, `${activeCount}개 활성`)}
            </span>
          )}
          {loadState === "ready" && (
            <button
              type="button"
              className="gp-secondary gp-refresh-button"
              onClick={() => void loadList({ silent: true })}
              disabled={refreshing}
              aria-busy={refreshing}
              title={l(
                "Refresh delivery progress and compliance reports",
                "전달 진행 상황과 준수 보고 새로고침",
              )}
            >
              {refreshing
                ? l("Refreshing…", "새로고침 중…")
                : l("Refresh", "새로고침")}
            </button>
          )}
          {loadState !== "unsupported" && (
            <button
              type="button"
              className="gp-add-button"
              onClick={openCreate}
              disabled={loadState !== "ready"}
            >
              {l("Add policy", "정책 추가")}
            </button>
          )}
        </div>
      </div>

      {notice && (
        <div className="gp-notice" role="status">
          <span>{notice}</span>
          <button
            type="button"
            className="gp-notice-close"
            aria-label={l("Dismiss", "닫기")}
            onClick={() => setNotice(null)}
          >
            ×
          </button>
        </div>
      )}

      {refreshError && loadState === "ready" && (
        <div className="gp-error-block gp-refresh-error" role="alert">
          <p className="gp-error">{refreshError}</p>
        </div>
      )}

      {loadState === "loading" && (
        <div className="gp-state" role="status" aria-live="polite">
          <div className="gp-loading">
            <span className="gp-spinner" aria-hidden="true" />
            {l("Loading policies…", "정책을 불러오는 중…")}
          </div>
        </div>
      )}

      {loadState === "unsupported" && (
        <div className="gp-state" role="status">
          <p>
            {l(
              "Policy management is not available on this server yet.",
              "이 서버에서는 아직 정책 관리를 사용할 수 없습니다.",
            )}
          </p>
          {loadError && <p className="gp-muted">{loadError}</p>}
          <button type="button" className="gp-secondary" onClick={() => void loadList()}>
            {l("Retry", "다시 시도")}
          </button>
        </div>
      )}

      {loadState === "error" && (
        <div className="gp-state gp-state-error" role="alert">
          <p>
            {loadError ||
              l("Could not load policies.", "정책을 불러오지 못했습니다.")}
          </p>
          <button type="button" className="gp-secondary" onClick={() => void loadList()}>
            {l("Retry", "다시 시도")}
          </button>
        </div>
      )}

      {loadState === "ready" && items.length === 0 && (
        <div className="gp-state" role="status">
          <p>{l("No policies yet.", "아직 정책이 없습니다.")}</p>
        </div>
      )}

      {loadState === "ready" && items.length > 0 && (
        <ul className="gp-list" aria-label={l("Security policies", "보안 정책")}>
          {items.map((item) => {
            const supported =
              isModule(item.module) && isAction(item.action) && isMode(item.mode);
            return (
              <li className="gp-row" key={item.id}>
                <div className="gp-row-main">
                  <span className="gp-shield" aria-hidden="true">
                    <svg viewBox="0 0 16 16" fill="none">
                      <path
                        d="M8 1.25 13 3v4.1c0 3.15-2.05 5.88-5 7.15-2.95-1.27-5-4-5-7.15V3l5-1.75Z"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinejoin="round"
                      />
                      <path
                        d="m5.7 7.9 1.5 1.5 3.1-3.1"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </span>
                  <div className="gp-row-copy">
                    <button
                      type="button"
                      className="gp-title-button"
                      onClick={() => openPolicy(item)}
                      aria-label={l(`Edit policy ${item.title}`, `${item.title} 정책 편집`)}
                      title={l("Edit policy", "정책 편집")}
                    >
                      {item.title}
                    </button>
                    <div className="gp-row-meta">
                      <span className="gp-meta-scope">{groupLabel(item.groupId)}</span>
                      {!supported && (
                        <span className="gp-unsupported">
                          {l("Unsupported setting", "지원되지 않는 설정")}
                        </span>
                      )}
                      <span className={`gp-mode gp-mode-${item.mode}`}>{modeLabel(item.mode)}</span>
                      <span className="gp-updated">
                        {l(`Modified ${formatDate(item.updatedAt)}`, `${formatDate(item.updatedAt)} 수정`)}
                        {" · "}
                        {l("Source", "출처")} {item.source || "—"}
                      </span>
                    </div>
                    {item.enabled ? (
                      renderDeliveryCounts(item.delivery, item.targets)
                    ) : (
                      <span className="gp-delivery-inactive">
                        {l("No active delivery while inactive", "비활성 상태로 활성 전달 없음")}
                      </span>
                    )}
                  </div>
                </div>
                {item.enabled ? (
                  <div
                    className="gp-compliance"
                    role="group"
                    aria-label={l(
                      `${item.compliant} compliant of ${item.targets} targets, ${item.unknown} unknown reports (compliance observations, separate from delivery)`,
                      `대상 ${item.targets}대 중 ${item.compliant}대 준수, ${item.unknown}대 미확인 (전달과 별도의 준수 관측치)`,
                    )}
                  >
                    <span className="gp-compliance-count">
                      {item.compliant}/{item.targets}
                    </span>
                    <span className="gp-compliance-unknown">
                      {l(`unknown ${item.unknown}`, `미확인 ${item.unknown}`)}
                    </span>
                  </div>
                ) : (
                  <div
                    className="gp-compliance"
                    role="group"
                    aria-label={l(`${item.title} is inactive`, `${item.title} 정책 비활성`)}
                  >
                    <span className="gp-compliance-unknown">{l("Inactive", "비활성")}</span>
                  </div>
                )}
                <button
                  type="button"
                  role="switch"
                  className="gp-switch"
                  aria-checked={item.enabled}
                  aria-label={l(
                    item.enabled
                      ? `Preview disabling ${item.title}`
                      : `Preview enabling ${item.title}`,
                    `${item.title} ${item.enabled ? "비활성화" : "활성화"} 미리보기`,
                  )}
                  title={
                    supported
                      ? l("Preview enable/disable", "활성/비활성 미리보기")
                      : l(
                          "This policy uses a setting not supported for preview.",
                          "이 정책은 미리보기를 지원하지 않는 설정을 사용합니다.",
                        )
                  }
                  disabled={!supported || loadState !== "ready"}
                  onClick={() => openPolicy(item, true)}
                />
              </li>
            );
          })}
        </ul>
      )}

      {modalKind !== "none" && (
        <div
          className="gp-overlay"
          onMouseDown={(event) => {
            if (event.target !== event.currentTarget) return;
            if (editorSaving || rollbackSaving) return;
            if (modalKind === "editor") closeEditor();
            else closeRollback();
          }}
        >
          {editor && (
            <div
              className="gp-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="gp-editor-title"
              aria-busy={editorSaving}
              tabIndex={-1}
              ref={dialogRef}
            >
              <header className="gp-dialog-header">
                <div>
                  <h2 id="gp-editor-title" className="gp-dialog-title">
                    {editor.original ? l("Edit policy", "정책 편집") : l("Add policy", "정책 추가")}
                  </h2>
                  {editor.original && (
                    <p className="gp-dialog-subtitle">
                      {editor.original.title} · v{editor.original.version}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  className="gp-icon-button"
                  aria-label={l("Close editor", "편집기 닫기")}
                  onClick={() => closeEditor()}
                  disabled={editorSaving}
                >
                  ×
                </button>
              </header>

              <div className="gp-dialog-body">
                <form
                  className="gp-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (editorSaving || editor.previewStatus === "loading") return;
                    requestPreview(editor.draft, editorSessionRef.current);
                  }}
                >
                  <div className="gp-field">
                    <label className="gp-field-label" htmlFor="gp-title">
                      {l("Title", "제목")}
                    </label>
                    <input
                      id="gp-title"
                      className="gp-input"
                      data-autofocus
                      value={editor.draft.title}
                      onChange={(event) => updateDraft({ title: event.target.value })}
                      disabled={editorSaving}
                      required
                      autoComplete="off"
                    />
                  </div>

                  <div className="gp-form-grid">
                    <div className="gp-field">
                      <label className="gp-field-label" htmlFor="gp-module">
                        {l("Module", "모듈")}
                      </label>
                      <select
                        id="gp-module"
                        className="gp-select"
                        value={editor.draft.module}
                        onChange={(event) => updateDraft({ module: event.target.value })}
                        disabled={editorSaving}
                      >
                        {!isModule(editor.draft.module) && (
                          <option value={editor.draft.module} disabled>
                            {`${editor.draft.module} (${l("unsupported", "지원 안 됨")})`}
                          </option>
                        )}
                        {MODULES.map((value) => (
                          <option key={value} value={value}>
                            {moduleLabel(value)}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="gp-field">
                      <label className="gp-field-label" htmlFor="gp-action">
                        {l("Action", "작업")}
                      </label>
                      <select
                        id="gp-action"
                        className="gp-select"
                        value={editor.draft.action}
                        onChange={(event) => updateDraft({ action: event.target.value })}
                        disabled={editorSaving}
                      >
                        {!isAction(editor.draft.action) && (
                          <option value={editor.draft.action} disabled>
                            {`${editor.draft.action} (${l("unsupported", "지원 안 됨")})`}
                          </option>
                        )}
                        {ACTIONS.map((value) => (
                          <option key={value} value={value}>
                            {actionLabel(value)}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="gp-form-grid">
                    <div className="gp-field">
                      <label className="gp-field-label" htmlFor="gp-policy-mode">
                        {l("Mode", "모드")}
                      </label>
                      <select
                        id="gp-policy-mode"
                        className="gp-select"
                        value={editor.draft.mode}
                        onChange={(event) => updateDraft({ mode: event.target.value })}
                        disabled={editorSaving}
                      >
                        {!isMode(editor.draft.mode) && (
                          <option value={editor.draft.mode} disabled>
                            {`${editor.draft.mode} (${l("unsupported", "지원 안 됨")})`}
                          </option>
                        )}
                        {MODES.map((value) => (
                          <option key={value} value={value}>
                            {modeLabel(value)}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="gp-field">
                      <label className="gp-field-label" htmlFor="gp-group">
                        {l("Group scope", "그룹 범위")}
                      </label>
                      <select
                        id="gp-group"
                        className="gp-select"
                        value={editor.draft.groupId ?? ""}
                        onChange={(event) => updateDraft({ groupId: event.target.value || null })}
                        disabled={editorSaving}
                      >
                        <option value="">{l("All groups", "모든 그룹")}</option>
                        {editor.draft.groupId && !groupById.has(editor.draft.groupId) && (
                          <option value={editor.draft.groupId} disabled>
                            {`${editor.draft.groupId} (${l("unavailable", "사용 불가")})`}
                          </option>
                        )}
                        {groups.map((group) => (
                          <option key={group.id} value={group.id}>
                            {groupLabel(group.id)}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <label className="gp-checkbox-field">
                    <input
                      type="checkbox"
                      checked={editor.draft.enabled}
                      onChange={(event) => updateDraft({ enabled: event.target.checked })}
                      disabled={editorSaving}
                    />
                    <span>{l("Enabled", "사용")}</span>
                  </label>

                  {(!isModule(editor.draft.module) ||
                    !isAction(editor.draft.action) ||
                    !isMode(editor.draft.mode)) && (
                    <p className="gp-note-warn">
                      {l(
                        "This policy uses a setting not supported by this editor. Choose a supported value before previewing.",
                        "이 정책은 이 편집기에서 지원하지 않는 설정을 사용합니다. 미리보기 전에 지원되는 값을 선택하세요.",
                      )}
                    </p>
                  )}

                  <div className="gp-editor-actions">
                    <button
                      type="submit"
                      className="gp-secondary"
                      disabled={editorSaving || editor.previewStatus === "loading"}
                    >
                      {editor.previewStatus === "loading"
                        ? l("Previewing…", "미리보는 중…")
                        : l("Preview changes", "변경 미리보기")}
                    </button>
                  </div>
                </form>

                {editorDeliveryItem && (
                  <section
                    className="gp-delivery-panel"
                    aria-labelledby="gp-delivery-panel-title"
                  >
                    <div className="gp-delivery-panel-header">
                      <h3 id="gp-delivery-panel-title" className="gp-section-title">
                        {l("Current delivery progress", "현재 전달 진행 상황")}
                      </h3>
                      <span className="gp-delivery-version">v{editorDeliveryItem.version}</span>
                    </div>
                    {editorDeliveryItem.enabled ? (
                      renderDeliveryCounts(editorDeliveryItem.delivery, editorDeliveryItem.targets)
                    ) : (
                      <p className="gp-muted">
                        {l(
                          "This policy is inactive, so it has no active delivery.",
                          "이 정책은 비활성 상태이므로 활성 전달이 없습니다.",
                        )}
                      </p>
                    )}
                  </section>
                )}

                <section
                  className="gp-preview"
                  aria-labelledby="gp-preview-title"
                  aria-busy={editor.previewStatus === "loading"}
                >
                  <h3 id="gp-preview-title" className="gp-section-title">
                    {l("Preview & approval", "미리보기 및 승인")}
                  </h3>
                  {editor.previewStatus === "idle" && (
                    <p className="gp-muted">
                      {l(
                        "Preview to compare scope, effective device reports, and conflicts before publishing.",
                        "게시 전에 범위, 기기의 실제 적용 보고, 충돌을 비교하려면 미리보기를 실행하세요.",
                      )}
                    </p>
                  )}
                  {editor.previewStatus === "loading" && (
                    <div className="gp-loading" role="status">
                      <span className="gp-spinner" aria-hidden="true" />
                      {l(
                        "Checking target devices and effective reports…",
                        "대상 기기와 실제 적용 보고를 확인하는 중…",
                      )}
                    </div>
                  )}
                  {editor.previewStatus === "error" && (
                    <p className="gp-error" role="alert">
                      {editor.previewError}
                    </p>
                  )}
                  {editor.previewStatus === "ready" && editorPreview && (
                    <>
                      <p className="gp-sr-only" role="status">
                        {l(
                          `Preview ready: ${editorPreview.result.targets} targets, ${editorPreview.result.different} applied differences, ${editorPreview.result.unknown} unknown reports, ${editorPreview.result.conflicts.length} conflicts.`,
                          `미리보기 준비 완료: 대상 ${editorPreview.result.targets}대, 적용 차이 ${editorPreview.result.different}대, 미확인 보고 ${editorPreview.result.unknown}대, 충돌 ${editorPreview.result.conflicts.length}건.`,
                        )}
                      </p>
                      <div className="gp-stats">
                        <div className="gp-stat">
                          <span className="gp-stat-label">{l("Targets", "대상 기기")}</span>
                          <span className="gp-stat-value">{editorPreview.result.targets}</span>
                        </div>
                        <div className="gp-stat">
                          <span className="gp-stat-label">
                            {l("Applied differences", "적용 차이")}
                          </span>
                          <span className="gp-stat-value">{editorPreview.result.different}</span>
                        </div>
                        <div className="gp-stat">
                          <span className="gp-stat-label">
                            {l("Unknown reports", "미확인 보고")}
                          </span>
                          <span className="gp-stat-value">{editorPreview.result.unknown}</span>
                        </div>
                        <div
                          className={
                            editorPreview.result.conflicts.length > 0
                              ? "gp-stat gp-stat-alert"
                              : "gp-stat"
                          }
                        >
                          <span className="gp-stat-label">{l("Conflicts", "충돌")}</span>
                          <span className="gp-stat-value">
                            {editorPreview.result.conflicts.length}
                          </span>
                        </div>
                      </div>
                      <p className="gp-muted">
                        {l(
                          "Counts compare requested policy against actual device effective reports in scope.",
                          "수치는 범위 내 기기의 실제 적용 보고와 요청한 정책을 비교한 결과입니다.",
                        )}
                      </p>

                      <div className="gp-compare">
                        <div className="gp-compare-col">
                          <h4 className="gp-compare-title">
                            {l("Before (active)", "변경 전(활성)")}
                          </h4>
                          {editor.original ? (
                            <dl className="gp-dl">
                              {compareRows(editor.original).map(([label, value]) => (
                                <div key={label}>
                                  <dt>{label}</dt>
                                  <dd>{value}</dd>
                                </div>
                              ))}
                            </dl>
                          ) : (
                            <p className="gp-muted">{l("New policy", "새 정책")}</p>
                          )}
                        </div>
                        <div className="gp-compare-col">
                          <h4 className="gp-compare-title">
                            {l("After (requested)", "변경 후(요청)")}
                          </h4>
                          <dl className="gp-dl">
                            {compareRows(editor.draft).map(([label, value]) => (
                              <div key={label}>
                                <dt>{label}</dt>
                                <dd>{value}</dd>
                              </div>
                            ))}
                          </dl>
                        </div>
                      </div>

                      {!editor.draft.enabled && (
                        <p className="gp-warn" role="status">
                          {editor.original?.enabled
                            ? l(
                                "Policy removal: disabling removes this policy from active enforcement. Its targets follow other policies and device settings.",
                                "정책 해제: 비활성화하면 이 정책이 활성 적용에서 제거되며 대상 기기는 다른 정책과 기기 설정을 따릅니다.",
                              )
                            : l(
                                "This policy is inactive. Its targets follow other policies and device settings.",
                                "이 정책은 비활성 상태입니다. 대상 기기는 다른 정책과 기기 설정을 따릅니다.",
                              )}
                        </p>
                      )}

                      <div className="gp-approval">
                        <strong>{l("Approval summary", "승인 요약")}</strong>
                        <p>
                          {!editor.draft.enabled
                            ? l(
                                "No active delivery while disabled; other policies and device settings apply.",
                                "비활성 상태에서는 활성 전달이 없으며 다른 정책과 기기 설정을 따릅니다.",
                              )
                            : editor.draft.mode === "recommend"
                              ? editor.draft.action === "approval_required"
                                ? l(
                                    `Recommended: ${editorPreview.result.targets} target(s) should require approval before this action is allowed. This is a recommendation only; devices are not guaranteed to enforce it.`,
                                    `권고: 대상 ${editorPreview.result.targets}대는 이 작업을 허용하기 전에 승인을 요구하는 것이 권장됩니다. 권고 사항일 뿐이며 기기가 이를 강제 적용한다고 보장할 수 없습니다.`,
                                  )
                                : editor.draft.action === "deny"
                                  ? l(
                                      `Recommended: ${editorPreview.result.targets} target(s) should deny this action. This is a recommendation only; devices are not guaranteed to enforce it.`,
                                      `권고: 대상 ${editorPreview.result.targets}대는 이 작업을 거부하는 것이 권장됩니다. 권고 사항일 뿐이며 기기가 이를 강제 적용한다고 보장할 수 없습니다.`,
                                    )
                                  : l(
                                      `Recommended: ${editorPreview.result.targets} target(s) should allow this action. This is a recommendation only; devices are not guaranteed to enforce it.`,
                                      `권고: 대상 ${editorPreview.result.targets}대는 이 작업을 허용하는 것이 권장됩니다. 권고 사항일 뿐이며 기기가 이를 강제 적용한다고 보장할 수 없습니다.`,
                                    )
                              : editor.draft.action === "approval_required"
                                ? l(
                                    `Approval requested for ${editorPreview.result.targets} target(s) before this action is allowed. Publishing does not guarantee enforcement; check delivery and device reports.`,
                                    `대상 ${editorPreview.result.targets}대에 이 작업 허용 전 승인을 요청합니다. 게시만으로 강제 적용이 보장되지 않으므로 전달 및 기기 보고를 확인하세요.`,
                                  )
                                : editor.draft.action === "deny"
                                  ? l(
                                      `Requested: deny this action on ${editorPreview.result.targets} target(s). Publishing does not guarantee enforcement; check delivery and device reports.`,
                                      `요청: 대상 ${editorPreview.result.targets}대에서 이 작업을 거부합니다. 게시만으로 강제 적용이 보장되지 않으므로 전달 및 기기 보고를 확인하세요.`,
                                    )
                                  : l(
                                      `Requested: allow this action on ${editorPreview.result.targets} target(s). Publishing does not guarantee enforcement; check delivery and device reports.`,
                                      `요청: 대상 ${editorPreview.result.targets}대에서 이 작업을 허용합니다. 게시만으로 강제 적용이 보장되지 않으므로 전달 및 기기 보고를 확인하세요.`,
                                    )}
                        </p>
                        <p className="gp-muted">
                          {`${editor.draft.title.trim() || l("Untitled policy", "제목 없는 정책")} · ${moduleLabel(editor.draft.module)} · ${actionLabel(editor.draft.action)} · ${modeLabel(editor.draft.mode)} · ${groupLabel(editor.draft.groupId)}`}
                        </p>
                      </div>

                      {editorEdited && (
                        <p className="gp-warn" role="alert">
                          {l(
                            "The policy was edited after preview. Preview again before publishing.",
                            "미리보기 후 정책이 수정되었습니다. 게시 전에 다시 미리보기하세요.",
                          )}
                        </p>
                      )}
                      {editorStale && (
                        <p className="gp-warn" role="alert">
                          {l(
                            "This policy changed or is no longer available on the server. Reload, then close and reopen the editor to preview the latest version.",
                            "서버에서 정책이 변경되었거나 더 이상 사용할 수 없습니다. 목록을 다시 불러온 뒤 편집기를 닫고 다시 열어 최신 버전을 미리보기하세요.",
                          )}
                        </p>
                      )}
                      {editorConflicts.length > 0 && (
                        <div className="gp-conflicts" role="alert">
                          <strong>
                            {l(
                              "Conflicts must be resolved before publishing.",
                              "게시 전에 충돌을 해결해야 합니다.",
                            )}
                          </strong>
                          <ul>
                            {editorConflicts.map((conflict, index) => (
                              <li key={`${index}-${conflict}`}>{conflict}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {editorNoTargets && (
                        <p className="gp-warn" role="status">
                          {l(
                            "No target devices in scope. Publishing is disabled.",
                            "범위에 대상 기기가 없어 게시할 수 없습니다.",
                          )}
                        </p>
                      )}
                      {editorTargetsEmpty && editorDeactivation && (
                        <p className="gp-muted" role="status">
                          {l(
                            "No target devices are reported in this scope. This existing policy can still be deactivated because its scope is unchanged.",
                            "이 범위에 보고된 대상 기기가 없습니다. 기존 정책의 범위가 변경되지 않았으므로 비활성화할 수 있습니다.",
                          )}
                        </p>
                      )}

                      <label className="gp-confirm">
                        <input
                          type="checkbox"
                          checked={editor.confirmed}
                          onChange={(event) =>
                            setEditor((current) =>
                              current
                                ? { ...current, confirmed: event.target.checked }
                                : current,
                            )
                          }
                          disabled={!canConfirmEditor || editorSaving}
                        />
                        <span>
                          {!editor.draft.enabled
                            ? l(
                                "I confirm disabling this policy. After disabling, other policies and device settings apply.",
                                "이 정책을 비활성화하며 해제 후 다른 정책과 기기 설정을 따름을 확인합니다.",
                              )
                            : editor.draft.action === "approval_required"
                              ? l(
                                  `I confirm publishing this approval-required policy to ${editorPreview.result.targets} target(s).`,
                                  `승인이 필요한 이 정책을 대상 ${editorPreview.result.targets}대에 게시함을 확인합니다.`,
                                )
                              : l(
                                  `I confirm publishing this policy to ${editorPreview.result.targets} target(s).`,
                                  `이 정책을 대상 ${editorPreview.result.targets}대에 게시함을 확인합니다.`,
                                )}
                        </span>
                      </label>
                    </>
                  )}
                </section>

                {historyOriginal && (
                  <section className="gp-history" aria-labelledby="gp-history-title">
                    <h3 id="gp-history-title" className="gp-section-title">
                      {l("Version history", "버전 기록")}
                    </h3>
                    {historyVersions.length <= 1 ? (
                      <p className="gp-muted">
                        {l(
                          "No earlier versions are available for rollback.",
                          "롤백할 수 있는 이전 버전이 없습니다.",
                        )}
                      </p>
                    ) : (
                      <ul className="gp-history-list">
                        {historyVersions.map((version) => (
                          <li key={version}>
                            <span className="gp-version">
                              v{version}
                              {version === historyOriginal.version && (
                                <span className="gp-version-current">{l("current", "현재")}</span>
                              )}
                            </span>
                            {version !== historyOriginal.version && (
                              <button
                                type="button"
                                className="gp-link-button"
                                onClick={() => openRollback(historyOriginal, version)}
                                disabled={
                                  editorSaving ||
                                  editorStale ||
                                  editor.previewStatus === "loading"
                                }
                              >
                                {l(`Rollback to v${version}`, `v${version}로 롤백`)}
                              </button>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                )}

                {editor.saveState === "error" && (
                  <div className="gp-error-block" role="alert">
                    <p className="gp-error">{editor.saveError}</p>
                    <button
                      type="button"
                      className="gp-link-button"
                      onClick={() => void loadList()}
                      disabled={loadState === "loading"}
                    >
                      {l("Reload policies", "정책 다시 불러오기")}
                    </button>
                  </div>
                )}
              </div>

              <div className="gp-dialog-footer">
                <button
                  type="button"
                  className="gp-secondary"
                  onClick={() => closeEditor()}
                  disabled={editorSaving}
                >
                  {l("Cancel", "취소")}
                </button>
                <button
                  type="button"
                  className="gp-primary"
                  onClick={() => void publish()}
                  disabled={!canPublish}
                >
                  {editorSaving
                    ? l("Publishing…", "게시 중…")
                    : l("Publish policy", "정책 게시")}
                </button>
              </div>
            </div>
          )}

          {rollback && (
            <div
              className="gp-dialog gp-dialog-sm"
              role="dialog"
              aria-modal="true"
              aria-labelledby="gp-rollback-title"
              aria-busy={rollbackSaving}
              tabIndex={-1}
              ref={dialogRef}
            >
              <header className="gp-dialog-header">
                <div>
                  <h2 id="gp-rollback-title" className="gp-dialog-title">
                    {l("Confirm rollback", "롤백 확인")}
                  </h2>
                  <p className="gp-dialog-subtitle">
                    {rollback.title} · v{rollback.currentVersion} → v{rollback.targetVersion}
                  </p>
                </div>
                <button
                  type="button"
                  className="gp-icon-button"
                  aria-label={l("Close rollback", "롤백 닫기")}
                  onClick={() => closeRollback()}
                  disabled={rollbackSaving}
                >
                  ×
                </button>
              </header>

              <div className="gp-dialog-body">
                <p className="gp-muted">
                  {l(
                    `Roll back from v${rollback.currentVersion} to v${rollback.targetVersion}? A new version will be created; existing history is kept.`,
                    `v${rollback.currentVersion}에서 v${rollback.targetVersion}로 롤백할까요? 새 버전이 생성되며 기존 기록은 유지됩니다.`,
                  )}
                </p>
                <div className="gp-approval">
                  <strong>{l("Approval summary", "승인 요약")}</strong>
                  <p>
                    {l(
                      `Rollback requested for "${rollback.title}" from v${rollback.currentVersion} to v${rollback.targetVersion}. Publishing this rollback updates the active pointer and creates a new historical version.`,
                      `"${rollback.title}" 정책을 v${rollback.currentVersion}에서 v${rollback.targetVersion}로 롤백합니다. 활성 포인터가 갱신되고 새 기록 버전이 생성됩니다.`,
                    )}
                  </p>
                </div>
                <section
                  className="gp-preview"
                  aria-labelledby="gp-rollback-preview-title"
                  aria-busy={rollbackPreviewStatus === "loading"}
                >
                  <h3 id="gp-rollback-preview-title" className="gp-section-title">
                    {l("Rollback preview", "롤백 미리보기")}
                  </h3>
                  {rollbackPreviewStatus === "idle" && (
                    <p className="gp-muted">
                      {l(
                        "Preview the rollback before confirming.",
                        "확인하기 전에 롤백을 미리보기하세요.",
                      )}
                    </p>
                  )}
                  {rollbackPreviewStatus === "loading" && (
                    <div className="gp-loading" role="status">
                      <span className="gp-spinner" aria-hidden="true" />
                      {l(
                        "Previewing rollback against target devices…",
                        "대상 기기를 기준으로 롤백을 미리보는 중…",
                      )}
                    </div>
                  )}
                  {rollbackPreviewStatus === "error" && (
                    <>
                      <p className="gp-error" role="alert">
                        {rollback.previewError}
                      </p>
                      <button
                        type="button"
                        className="gp-link-button"
                        onClick={() =>
                          requestRollbackPreview(
                            rollback.itemId,
                            rollback.currentVersion,
                            rollback.targetVersion,
                            rollbackSessionRef.current,
                          )
                        }
                        disabled={rollbackSaving || rollbackStale}
                      >
                        {l("Retry rollback preview", "롤백 미리보기 다시 시도")}
                      </button>
                    </>
                  )}
                  {rollbackPreviewStatus === "ready" && rollbackPreview && (
                    <>
                      <p className="gp-sr-only" role="status">
                        {l(
                          `Rollback preview ready: ${rollbackPreview.result.targets} targets, ${rollbackPreview.result.different} applied differences, ${rollbackPreview.result.unknown} unknown reports, ${rollbackPreview.result.conflicts.length} conflicts.`,
                          `롤백 미리보기 준비 완료: 대상 ${rollbackPreview.result.targets}대, 적용 차이 ${rollbackPreview.result.different}대, 미확인 보고 ${rollbackPreview.result.unknown}대, 충돌 ${rollbackPreview.result.conflicts.length}건.`,
                        )}
                      </p>
                      <div className="gp-stats">
                        <div className="gp-stat">
                          <span className="gp-stat-label">{l("Targets", "대상 기기")}</span>
                          <span className="gp-stat-value">{rollbackPreview.result.targets}</span>
                        </div>
                        <div className="gp-stat">
                          <span className="gp-stat-label">
                            {l("Applied differences", "적용 차이")}
                          </span>
                          <span className="gp-stat-value">{rollbackPreview.result.different}</span>
                        </div>
                        <div className="gp-stat">
                          <span className="gp-stat-label">
                            {l("Unknown reports", "미확인 보고")}
                          </span>
                          <span className="gp-stat-value">{rollbackPreview.result.unknown}</span>
                        </div>
                        <div
                          className={
                            rollbackPreview.result.conflicts.length > 0
                              ? "gp-stat gp-stat-alert"
                              : "gp-stat"
                          }
                        >
                          <span className="gp-stat-label">{l("Conflicts", "충돌")}</span>
                          <span className="gp-stat-value">
                            {rollbackPreview.result.conflicts.length}
                          </span>
                        </div>
                      </div>
                      {rollbackConflicts.length > 0 && (
                        <div className="gp-conflicts" role="alert">
                          <strong>
                            {l(
                              "Conflicts must be resolved before rollback.",
                              "롤백 전에 충돌을 해결해야 합니다.",
                            )}
                          </strong>
                          <ul>
                            {rollbackConflicts.map((conflict, index) => (
                              <li key={`${index}-${conflict}`}>{conflict}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {rollbackPreviewExpired && !rollbackStale && (
                        <p className="gp-warn" role="alert">
                          {l(
                            "The rollback preview expired after 5 minutes. Preview again before confirming.",
                            "롤백 미리보기가 5분 후 만료되었습니다. 확인하기 전에 다시 미리보기하세요.",
                          )}
                        </p>
                      )}
                      {rollbackPreview.result.digest.length === 0 && (
                        <p className="gp-warn" role="alert">
                          {l(
                            "The rollback preview is missing a digest. Preview again before confirming.",
                            "롤백 미리보기에 다이제스트가 없습니다. 확인하기 전에 다시 미리보기하세요.",
                          )}
                        </p>
                      )}
                      {(rollbackPreviewExpired || rollbackPreview.result.digest.length === 0) &&
                        !rollbackStale && (
                          <button
                            type="button"
                            className="gp-link-button"
                            onClick={() =>
                              requestRollbackPreview(
                                rollback.itemId,
                                rollback.currentVersion,
                                rollback.targetVersion,
                                rollbackSessionRef.current,
                              )
                            }
                            disabled={rollbackSaving}
                          >
                            {l("Preview again", "다시 미리보기")}
                          </button>
                        )}
                    </>
                  )}
                </section>
                {rollbackStale && (
                  <p className="gp-warn" role="alert">
                    {l(
                      "This policy or version changed on the server. Close and reopen version history before retrying.",
                      "서버에서 정책 또는 버전이 변경되었습니다. 기록을 닫고 다시 연 뒤 시도하세요.",
                    )}
                  </p>
                )}
                <label className="gp-confirm">
                  <input
                    type="checkbox"
                    checked={rollback.confirmed}
                    onChange={(event) =>
                      setRollback((current) =>
                        current ? { ...current, confirmed: event.target.checked } : current,
                      )
                    }
                    disabled={rollbackSaving || rollbackStale || !rollbackPreviewReady}
                  />
                  <span>
                    {l(
                      "I confirm this rollback and understand a new version will be created.",
                      "이 롤백을 확인하며 새 버전이 생성됨을 이해합니다.",
                    )}
                  </span>
                </label>
                {rollback.state === "error" && (
                  <div className="gp-error-block" role="alert">
                    <p className="gp-error">{rollback.error}</p>
                    <button
                      type="button"
                      className="gp-link-button"
                      onClick={() => void loadList()}
                      disabled={loadState === "loading"}
                    >
                      {l("Reload policies", "정책 다시 불러오기")}
                    </button>
                  </div>
                )}
              </div>

              <div className="gp-dialog-footer">
                <button
                  type="button"
                  className="gp-secondary"
                  onClick={() => closeRollback()}
                  disabled={rollbackSaving}
                >
                  {l("Cancel", "취소")}
                </button>
                <button
                  type="button"
                  className="gp-primary"
                  onClick={() => void confirmRollback()}
                  disabled={!canConfirmRollback}
                >
                  {rollbackSaving
                    ? l("Rolling back…", "롤백 중…")
                    : l("Confirm rollback", "롤백 확인")}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
