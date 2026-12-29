import { useId, useLayoutEffect, useRef, useState } from "react";
import type {
  GroupChangeField, GroupChangesPage, GroupChangesQuery, GroupHealthQuery, Inventory,
  InventoryError, InventoryResult, ScopeRevision,
} from "./contracts.ts";
import { groupReadFailure } from "./groupReadFailure.ts";
import { useImeForm } from "./useImeForm.ts";
import "./groupChanges.css";

const FIELDS = {
  alias: "별칭",
  group: "그룹",
  owner: "담당자",
  tags: "태그",
} satisfies Record<GroupChangeField, string>;

const formatTime = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Seoul",
});

type ChangesInventory = Pick<Inventory, "getGroupChanges">;
type ChangesResult = InventoryResult<GroupChangesPage>;
type State = { kind: "idle" | "loading" } | { kind: "settled"; result: ChangesResult };
type Props = {
  inventory: ChangesInventory;
  scope: GroupHealthQuery;
  scopeRevision: ScopeRevision;
  onAccessError: (error: InventoryError) => void;
  onScopeMissing: (error: Extract<InventoryError, { status: 404 }>) => void;
};
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } } as const;

export async function readGroupChanges(
  inventory: ChangesInventory,
  query: GroupChangesQuery,
  request: { scopeRevision: ScopeRevision; signal: AbortSignal },
  onAccessError: Props["onAccessError"],
  publish: (result: ChangesResult) => void,
  onScopeMissing: Props["onScopeMissing"],
) {
  let result: ChangesResult;
  try {
    result = await inventory.getGroupChanges?.(query, request) ?? unavailable;
  } catch {
    result = unavailable;
  }
  if (result.ok) {
    const { data } = result;
    if (data.scopeRevision !== request.scopeRevision) {
      result = { ok: false, error: { status: 403, code: "forbidden" } };
    } else if (data.siteId !== query.siteId || data.groupId !== query.groupId
      || data.field !== query.field || data.device !== query.device) {
      result = unavailable;
    }
  }
  // The shell checks the originating session even after this panel cancels the request.
  if (!result.ok && (result.error.status === 401 || result.error.status === 403)) onAccessError(result.error);
  if (request.signal.aborted) return;
  if (!result.ok && result.error.status === 404) return onScopeMissing(result.error);
  publish(result);
}

export function GroupChangesResults({ page }: { page: GroupChangesPage }) {
  return (
    <div className="group-changes-result">
      <p>조회 기준 <time dateTime={page.asOf}>{formatTime.format(new Date(page.asOf))} KST</time></p>
      {page.items.length === 0 ? <p role="status">조건에 맞는 분류 변경 이력이 없습니다.</p> : (
        <ul className="group-changes-rows">
          {page.items.map((item, index) => (
            <li key={index} data-testid="group-changes-row">
              <dl>
                <dt>기기 ID</dt><dd>{item.id}</dd>
                <dt>등록 세대</dt><dd>{item.generation}</dd>
                <dt>기록된 작업자 ID</dt><dd>{item.actorId}</dd>
                <dt>기록 시각</dt>
                <dd><time dateTime={item.receivedAt}>{formatTime.format(new Date(item.receivedAt))} KST</time></dd>
                <dt>변경 항목</dt><dd>{item.fields.map(field => FIELDS[field]).join(", ")}</dd>
              </dl>
            </li>
          ))}
        </ul>
      )}
      {page.hasMore && <p data-testid="group-changes-more">추가 이력이 있습니다. 조건을 좁혀 다시 조회하세요.</p>}
    </div>
  );
}

function GroupChangesPanel({ inventory, scope, scopeRevision, onAccessError, onScopeMissing }: Props) {
  const imeForm = useImeForm();
  const [field, setField] = useState<GroupChangeField | "">("");
  const [device, setDevice] = useState("");
  const [state, setState] = useState<State>({ kind: "idle" });
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => active.current?.abort(), []);
  const result = state.kind === "settled" ? state.result : null;

  function clearResult() {
    active.current?.abort();
    active.current = null;
    setState({ kind: "idle" });
  }

  function read() {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setState({ kind: "loading" });
    void readGroupChanges(inventory, { ...scope, field: field || null, device: device || null },
      { scopeRevision, signal: controller.signal }, onAccessError,
      result => setState({ kind: "settled", result }), onScopeMissing);
  }

  return (
    <>
      <p>조회 시점에 이 범위에 속한 활성 기기의 이력을 최신순으로 최대 20건 표시합니다.</p>
      <p>작업자 ID는 변경 당시 기록된 내부 ID입니다.</p>
      <form className="group-health-controls group-changes-controls" {...imeForm} onSubmit={event => {
        event.preventDefault();
        read();
      }}>
        <label>변경 항목
          <select data-testid="group-changes-field" value={field} onChange={event => {
            clearResult();
            setField(event.currentTarget.value as GroupChangeField | "");
          }}>
            <option value="">전체</option>
            {Object.entries(FIELDS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
        <label>기기 ID
          <input type="text" data-testid="group-changes-device" value={device} onChange={event => {
            clearResult();
            setDevice(event.currentTarget.value);
          }} />
        </label>
        <button type="submit" className="org-button" data-testid="group-changes-read">
          {state.kind === "idle" ? "이력 조회" : "이력 다시 조회"}
        </button>
      </form>
      {state.kind === "loading" && <p role="status">분류 변경 이력을 불러오는 중입니다.</p>}
      {result && !result.ok && <p role="alert">분류 변경 이력을 불러올 수 없습니다. {groupReadFailure(result.error)}</p>}
      {result?.ok && <GroupChangesResults page={result.data} />}
    </>
  );
}

export function GroupChanges(props: Props) {
  const panel = useId();
  const [open, setOpen] = useState(false);
  return (
    <div className="group-changes">
      <button type="button" className="org-button" data-testid="group-changes-toggle"
        aria-expanded={open} aria-controls={panel} onClick={() => setOpen(!open)}>
        {open ? "분류 변경 이력 접기" : "분류 변경 이력 열기"}
      </button>
      <div id={panel} hidden={!open}>
        {open && <GroupChangesPanel {...props} />}
      </div>
    </div>
  );
}
