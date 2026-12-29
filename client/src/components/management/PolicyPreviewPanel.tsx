import { useLayoutEffect, useRef, useState } from "react";
import type {
  DeviceRow, Inventory, InventoryError, PolicyAction, PolicyDraft,
  PolicyPreview, PolicyPreviewModule, PolicyPreviewResult, ScopeRevision,
} from "./contracts.ts";
import { PolicyPreviewResults } from "./PolicyPreviewResults.tsx";
import "./policyPreview.css";

const MAX_TARGETS = 100;
const ACTIONS = {
  deny: "거부",
  approval_required: "승인 필요",
  allow: "허용",
} satisfies Record<PolicyAction, string>;

export function previewFailureMessage(code: string): string {
  switch (code) {
    case "invalid-preview":
      return "초안의 조직·그룹·기기 규칙과 선택한 대상을 확인하고 수정해 주세요.";
    case "not-found":
      return "대상을 찾을 수 없습니다. 현재 기기 목록을 다시 조회하고 대상을 선택해 주세요.";
    default:
      return "서버의 정책 미리보기 결과를 확인하지 못했습니다. 잠시 뒤 다시 비교해 주세요.";
  }
}

export function policyTargets(rows: readonly DeviceRow[]): PolicyDraft["targets"] | null {
  if (rows.length < 1 || rows.length > MAX_TARGETS) return null;
  const targets = [];
  const seen = new Set<string>();
  for (const { id, editVersion } of rows) {
    if (!editVersion || seen.has(id)) return null;
    seen.add(id);
    targets.push({ id, editVersion });
  }
  return targets;
}

export function policyGroups(rows: readonly DeviceRow[]) {
  const groups = new Map<string, { id: string; siteId: string; label: string }>();
  for (const { site, group } of rows) {
    if (group) groups.set(group.id, { id: group.id, siteId: site.id, label: `${site.label} / ${group.label}` });
  }
  const counts = new Map<string, number>();
  for (const { label } of groups.values()) counts.set(label, (counts.get(label) ?? 0) + 1);
  return Array.from(groups.values(), ({ id, siteId, label }) => ({
    id,
    label: (counts.get(label) ?? 0) > 1 ? `${label} (${siteId})` : label,
  }));
}

function ActionSelect({ label, testId, value, onChange }: {
  label: string;
  testId: string;
  value: PolicyAction;
  onChange: (value: PolicyAction) => void;
}) {
  return <label>{label}
    <select data-testid={testId} value={value} onChange={event => onChange(event.target.value as PolicyAction)}>
      {Object.entries(ACTIONS).map(([action, name]) => <option key={action} value={action}>{name}</option>)}
    </select>
  </label>;
}

type PreviewState =
  | { kind: "idle" | "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; preview: PolicyPreview };

export function PolicyPreviewPanel({ rows, inventory, scopeRevision, onAccessError, onStale }: {
  rows: readonly DeviceRow[];
  inventory: Pick<Inventory, "previewPolicy">;
  scopeRevision: ScopeRevision;
  onAccessError: (error: InventoryError) => void;
  onStale: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [module, setModule] = useState<PolicyPreviewModule>("terminal");
  const [organization, setOrganization] = useState<PolicyAction>("deny");
  const [group, setGroup] = useState("");
  const [groupAction, setGroupAction] = useState<PolicyAction>("deny");
  const [device, setDevice] = useState("");
  const [deviceAction, setDeviceAction] = useState<PolicyAction>("deny");
  const [state, setState] = useState<PreviewState>({ kind: "idle" });
  const pending = useRef<AbortController | null>(null);
  const targets = policyTargets(rows);
  const groups = policyGroups(rows);

  useLayoutEffect(() => {
    setOpen(false);
    setState({ kind: "idle" });
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [inventory, scopeRevision]);

  function discardResult() {
    pending.current?.abort();
    pending.current = null;
    setState({ kind: "idle" });
  }

  async function submit() {
    if (!open || !targets || !inventory.previewPolicy || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setState({ kind: "loading" });
    let result: PolicyPreviewResult;
    try {
      result = await inventory.previewPolicy({
        module, organization, targets,
        group: group ? { id: group, action: groupAction } : null,
        device: device ? { id: device, action: deviceAction } : null,
      }, { scopeRevision, signal: controller.signal });
    } catch {
      result = { ok: false, error: { status: 503, code: "unavailable" } };
    }
    // Scope the access error to the live session, even if this draft was discarded.
    if (!result.ok && (result.error.status === 401 || result.error.status === 403)) {
      onAccessError(result.error);
    }
    if (pending.current !== controller) return;
    pending.current = null;

    if (result.ok && result.data.scopeRevision === scopeRevision && result.data.module === module) {
      setState({ kind: "ready", preview: result.data });
    } else if (!result.ok && result.error.code === "stale-preview") {
      onStale();
    } else {
      setState({ kind: "error", message: previewFailureMessage(result.ok ? "unavailable" : result.error.code) });
    }
  }

  if (rows.length === 0) return null;
  return <section className="rm-policy-preview" aria-label="정책 미리보기">
    <button type="button" data-testid="policy-open" aria-expanded={open} disabled={!targets}
      onClick={() => { discardResult(); setOpen(!open); }}>정책 미리보기</button>
    {!targets && <p>{rows.length > MAX_TARGETS
      ? "정책 미리보기는 최대 100대까지 가능합니다."
      : "선택한 기기 정보를 다시 조회한 뒤 선택해 주세요."}</p>}
    {open && <form onSubmit={event => { event.preventDefault(); void submit(); }} onChange={discardResult}>
      <p>선택한 {rows.length}대의 조직 정책 초안을 비교합니다.</p>
      <fieldset>
        <legend>정책 초안</legend>
        <label>모듈
          <select data-testid="policy-module" value={module} onChange={event => setModule(event.target.value as PolicyPreviewModule)}>
            <option value="terminal">터미널</option>
            <option value="clipboard.text-image">텍스트·이미지 클립보드</option>
            <option value="session.view-only">보기 전용 세션 요청</option>
          </select>
        </label>
        <ActionSelect label="조직 규칙" testId="policy-organization" value={organization} onChange={setOrganization} />
        <label>예외 그룹
          <select data-testid="policy-group" value={group} onChange={event => setGroup(event.target.value)}>
            <option value="">미지정</option>
            {groups.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
          </select>
        </label>
        {group && <ActionSelect label="그룹 규칙" testId="policy-group-action" value={groupAction} onChange={setGroupAction} />}
        <label>예외 기기
          <select data-testid="policy-device" value={device} onChange={event => setDevice(event.target.value)}>
            <option value="">미지정</option>
            {rows.map(row => <option key={row.id} value={row.id}>{row.name} ({row.id})</option>)}
          </select>
        </label>
        {device && <ActionSelect label="기기 규칙" testId="policy-device-action" value={deviceAction} onChange={setDeviceAction} />}
        <button data-testid="policy-submit" type="submit" disabled={!targets || state.kind === "loading"}>초안 비교</button>
      </fieldset>
      {module === "session.view-only" && <p>
        이 초안은 현장 잠금 설정을 변경하지 않습니다. 보기 전용 세션 요청을 거부해도 원격 입력이 허용되지는 않습니다.
      </p>}
    </form>}
    {state.kind === "loading" && <p role="status">정책 초안을 비교하는 중입니다.</p>}
    {state.kind === "error" && <p role="alert" data-testid="policy-preview-error">{state.message}</p>}
    {state.kind === "ready" && <PolicyPreviewResults preview={state.preview} rows={rows} />}
  </section>;
}
