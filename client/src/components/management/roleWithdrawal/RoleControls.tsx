import { createContext, useContext, useId, useState, type ReactNode } from "react";
import type { RoleBinding, RolePermission } from "../../../../management/roleWithdrawal/transport.ts";
import type { TeamSnapshot } from "../../../../management/organizationTeam/model.ts";
import type { ManagementSession } from "../contracts.ts";
import { useRoleReview } from "./useRoleReview.ts";
import "./roleControls.css";

const RoleContext = createContext<{
  session: ManagementSession;
  epoch: number;
  onEnded: () => void;
} | null>(null);

export function RoleProvider({ session, onEnded, children }: {
  session: ManagementSession; onEnded: () => void; children: ReactNode;
}) {
  const [scope, setScope] = useState({ session, epoch: 0, ended: false });
  if (scope.session !== session) {
    setScope({ session, epoch: scope.epoch + 1, ended: false });
    return children;
  }

  return <RoleContext.Provider value={scope.ended ? null : {
    session,
    epoch: scope.epoch,
    onEnded: () => {
      setScope(current => current.session === session ? { ...current, ended: true } : current);
      onEnded();
    },
  }}>{children}</RoleContext.Provider>;
}

const labels = {
  en: {
    review: "Review permissions", recheck: "Recheck permissions", remove: "Withdraw",
    confirm: "Confirm withdrawal", cancel: "Cancel", close: "Close", receipt: "Permission withdrawn",
    target: (member: string, permission: string) => `Withdraw “${permission}” from “${member}”?`,
    irreversible: "This action cannot be undone here.",
    cancelled: "Review cancelled.", loading: "Checking permissions…", saving: "Withdrawing permission…",
    refreshing: "Checking remaining permissions…", empty: "No eligible permissions remain.",
    changed: "Permissions or session scope changed. Recheck permissions.",
    ended: "Access ended. Sign in again.", failed: "Request failed. Recheck permissions before taking action.",
    refreshFailed: "Permission withdrawn. Could not check remaining permissions. Recheck permissions.",
    refreshChanged: "Permission withdrawn. Permissions or session scope changed. Recheck permissions.",
    permission: { "device.read": "Read devices", export: "Export" },
  },
  ko: {
    review: "권한 확인", recheck: "권한 다시 확인", remove: "회수",
    confirm: "회수 확인", cancel: "취소", close: "닫기", receipt: "권한을 회수했습니다",
    target: (member: string, permission: string) => `“${member}”의 “${permission}” 권한을 회수할까요?`,
    irreversible: "이 화면에서 되돌릴 수 없습니다.",
    cancelled: "권한 확인을 취소했습니다.", loading: "권한을 확인하는 중입니다.", saving: "권한을 회수하는 중입니다.",
    refreshing: "남은 권한을 확인하는 중입니다.", empty: "회수할 수 있는 권한이 없습니다.",
    changed: "권한 또는 세션 범위가 변경되었습니다. 권한을 다시 확인하세요.",
    ended: "접근이 종료되었습니다. 다시 로그인하세요.", failed: "요청에 실패했습니다. 권한을 다시 확인한 뒤 진행하세요.",
    refreshFailed: "권한을 회수했습니다. 남은 권한을 확인하지 못했습니다. 권한을 다시 확인하세요.",
    refreshChanged: "권한을 회수했습니다. 권한 또는 세션 범위가 변경되었습니다. 권한을 다시 확인하세요.",
    permission: { "device.read": "기기 읽기", export: "내보내기" },
  },
} satisfies Record<"ko" | "en", { permission: Record<RolePermission, string> } & Record<string, unknown>>;

type Language = keyof typeof labels;

function Review({ binding, member, language, onEnded }: {
  binding: RoleBinding; member: string; language: Language; onEnded: () => void;
}) {
  const { state, review, select, dismiss, confirm } = useRoleReview(binding, member, onEnded);
  const description = useId();
  const panel = useId();
  const copy = labels[language];
  const { memberId } = binding;
  const open = state.kind !== "closed" && state.kind !== "ended";
  const busy = state.kind === "loading" || state.kind === "saving" || state.kind === "refreshing";
  const receipt = state.kind === "refreshing" || state.kind === "ready" ? state.receipt : undefined;
  const status = state.kind === "ready" ? (state.inspection.permissions.length ? "" : copy.empty)
    : state.kind === "closed" || state.kind === "confirm" ? "" : copy[state.kind];

  return <div className="org-role-review">
    <button type="button" data-testid={`role-review-${memberId}`} aria-expanded={open}
      aria-controls={open ? panel : undefined} aria-label={`${open ? copy.recheck : copy.review} · ${member}`}
      onClick={review} disabled={busy || state.kind === "confirm" || state.kind === "ended"}>
      {open ? copy.recheck : copy.review}
    </button>
    {open && <div className="org-role-review__panel" id={panel} data-testid={`role-panel-${memberId}`}>
      <div role="status" aria-live="polite" aria-atomic="true" className="org-role-review__status">
        {receipt && <p data-testid={`role-receipt-${memberId}`}>{copy.receipt} · {copy.permission[receipt.permission]}</p>}
        {status && <p>{status}</p>}
      </div>
      {state.kind === "ready" && state.inspection.permissions.length > 0 && <ul className="org-role-review__permissions">
        {state.inspection.permissions.map(permission => <li key={permission}>
          <button type="button" data-testid={`role-remove-${memberId}-${permission}`}
            aria-label={`${copy.remove} · ${copy.permission[permission]} · ${member}`}
            onClick={() => select(permission)}>{copy.remove} · {copy.permission[permission]}</button>
        </li>)}
      </ul>}
      {state.kind === "confirm" && <div id={description} className="org-role-review__confirmation">
        <p><strong>{copy.target(state.member, copy.permission[state.command.permission])}</strong></p>
        <p>{copy.irreversible}</p>
      </div>}
      {state.kind !== "saving" && state.kind !== "cancelled" && <div className="org-role-review__actions">
        {state.kind === "confirm" && <button type="button" data-testid={`role-confirm-${memberId}`}
          aria-describedby={description} onClick={confirm}>{copy.confirm}</button>}
        <button type="button" data-testid={`role-cancel-${memberId}`} onClick={dismiss}>
          {state.kind === "confirm" || state.kind === "loading" ? copy.cancel : copy.close}
        </button>
      </div>}
    </div>}
  </div>;
}

export function RoleControls({ snapshot, session, memberId, member, language }: {
  snapshot: TeamSnapshot; session: ManagementSession; memberId: string; member: string; language: Language;
}) {
  const provider = useContext(RoleContext);
  if (!provider || provider.session !== session || !session.permissions.organization ||
      snapshot.organizationId !== session.organization.id || snapshot.principalId !== session.principal.id ||
      snapshot.scopeRevision !== session.scopeRevision) return null;
  const { organizationId, scopeRevision } = snapshot;
  return <Review key={JSON.stringify([provider.epoch, organizationId, memberId, scopeRevision, member])}
    binding={{ organizationId, memberId, scopeRevision }} member={member} language={language} onEnded={provider.onEnded} />;
}
