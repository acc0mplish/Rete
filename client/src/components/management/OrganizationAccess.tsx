import { createContext, useContext, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import {
  canReviewOrganization, matchesOrganizationAccess, organizationAccessMaxAge,
  organizationAccessPermissions, readOrganizationAccessSnapshot, type OrganizationAccessSnapshot,
} from "../../../management/organizationAccess.ts";
import type { ManagementSession } from "./contracts.ts";
import "./organizationAccess.css";

type AuthFailure = { status: 401; scopeRevision: string } | { status: 403 };
type Review = OrganizationAccessSnapshot | null | undefined;
const ReviewContext = createContext<{
  snapshot: Review;
  failure: AuthFailure | undefined;
  revoked: ReadonlySet<string>;
} | undefined>(undefined);

export function OrganizationAccessProvider({ value, authFailure, children }: {
  value: unknown;
  authFailure?: AuthFailure;
  children: ReactNode;
}) {
  // Only the trusted session owner can identify a login that must never be replayed.
  const [revoked, setRevoked] = useState<ReadonlySet<string>>(() => new Set());
  if (authFailure?.status === 401 && !revoked.has(authFailure.scopeRevision)) {
    setRevoked(new Set(revoked).add(authFailure.scopeRevision));
  }
  const snapshot = useMemo(() => authFailure ? null :
    value == null ? undefined : readOrganizationAccessSnapshot(value), [value, authFailure]);
  const review = useMemo(() => snapshot === undefined ? undefined :
    { snapshot, failure: authFailure, revoked }, [snapshot, authFailure, revoked]);
  return <ReviewContext.Provider value={review}>{children}</ReviewContext.Provider>;
}

export function useOrganizationAccessEnabled(session: ManagementSession): boolean {
  return useContext(ReviewContext) !== undefined && canReviewOrganization(session);
}

const labels = {
  en: {
    title: "Access review", fresh: "Directory sync current", stale: "Directory sync older than 5 minutes",
    denied: "Access review unavailable.", changed: "Review scope changed. Review rows are hidden.",
    login: "Your session expired. Sign in again.",
    expired: "Review verification expired. Review rows are hidden.",
    readOnly: "Read-only review", unavailable: "Actions unavailable while directory sync is stale",
    synced: "Oldest directory sync", checked: "Access checked", search: "Search principals or permissions",
    filter: "Role", all: "All roles", admin: "Administrator", viewer: "Viewer", sites: "Sites", groups: "Groups",
    permissions: "Allowed permissions", none: "No permissions in scope", empty: "No principals match.",
  },
  ko: {
    title: "접근 권한 검토", fresh: "디렉터리 동기화 최신", stale: "디렉터리 동기화 후 5분 초과",
    denied: "접근 권한을 검토할 수 없습니다.", changed: "검토 범위가 변경되어 구성원 목록을 숨겼습니다.",
    login: "로그인 세션이 만료되었습니다. 다시 로그인해 주세요.",
    expired: "검토 확인이 만료되어 구성원 목록을 숨겼습니다.",
    readOnly: "읽기 전용 검토", unavailable: "동기화가 지연되어 작업을 실행할 수 없습니다.",
    synced: "가장 오래된 디렉터리 동기화", checked: "접근 확인", search: "구성원 또는 권한 검색",
    filter: "역할", all: "모든 역할", admin: "관리자", viewer: "조회자", sites: "사업장", groups: "그룹",
    permissions: "허용된 권한", none: "범위 내 권한 없음", empty: "조건에 맞는 구성원이 없습니다.",
  },
} as const;

const permissionLabels = {
  en: ["Read members", "Assign members", "Edit members", "Read devices", "Run sessions",
    "Release policies", "Approve requests", "Export", "Manage roles"],
  ko: ["구성원 조회", "구성원 배정", "구성원 편집", "기기 조회", "세션 실행",
    "정책 릴리스", "요청 승인", "내보내기", "역할 관리"],
} as const;

type Language = keyof typeof labels;

function useReviewTime(snapshot: OrganizationAccessSnapshot | null | undefined) {
  const [, setTime] = useState(0);
  const now = Date.now();
  useEffect(() => {
    if (!snapshot || snapshot.checkedAt > now) return;
    const next = [snapshot.directorySyncedAt, snapshot.checkedAt]
      .map(time => time + organizationAccessMaxAge + 1).find(deadline => deadline > now);
    const refresh = () => setTime(time => time + 1);
    const timer = next === undefined ? undefined : window.setTimeout(refresh, Math.max(0, next - Date.now()));
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [snapshot, now]);
  return now;
}

function ReviewRows({ snapshot, language }: { snapshot: OrganizationAccessSnapshot; language: Language }) {
  const copy = labels[language];
  const [query, setQuery] = useState("");
  const [role, setRole] = useState("");
  const search = query.trim().toLowerCase();
  const permissionLabel = (permission: typeof organizationAccessPermissions[number]) =>
    permissionLabels[language][organizationAccessPermissions.indexOf(permission)];
  const rows = snapshot.rows.filter(row =>
    (!role || role === row.role) && (!search ||
      row.label.toLowerCase().includes(search) || row.id.toLowerCase().includes(search) ||
      row.permissions.some(permission => permission.includes(search) ||
        permissionLabel(permission).toLowerCase().includes(search))),
  );
  return <>
    <div className="org-access__filters">
      <label>{copy.search}
        <input type="search" maxLength={160} value={query} data-testid="organization-access-search"
          onChange={event => setQuery(event.target.value)} />
      </label>
      <label>{copy.filter}
        <select value={role} data-testid="organization-access-role" onChange={event => setRole(event.target.value)}>
          <option value="">{copy.all}</option>
          <option value="admin">{copy.admin}</option>
          <option value="viewer">{copy.viewer}</option>
        </select>
      </label>
    </div>
    {rows.length === 0 ? <p role="status" data-testid="organization-access-empty">{copy.empty}</p> :
      <ul className="org-access__rows" data-testid="organization-access-rows">
        {rows.map(row => <li key={row.id} className="org-access__row" data-testid="organization-access-row">
          <div className="org-access__principal"><strong>{row.label}</strong><span>{copy[row.role]}</span></div>
          <p className="org-access__scopes">{copy.sites} {row.siteCount} · {copy.groups} {row.groupCount}</p>
          <div className="org-access__permissions">
            <span>{copy.permissions}</span>
            {row.permissions.length === 0 ? <p>{copy.none}</p> :
              <ul aria-label={copy.permissions}>{row.permissions.map(permission =>
                <li key={permission}>{permissionLabel(permission)}</li>)}</ul>}
          </div>
        </li>)}
      </ul>}
  </>;
}

export function OrganizationAccess({ session, language = "ko" }: { session: ManagementSession; language?: Language }) {
  const review = useContext(ReviewContext);
  const snapshot = review?.snapshot;
  const current = snapshot && matchesOrganizationAccess(snapshot, session) ? snapshot : undefined;
  const revoked = current && review?.revoked.has(current.scopeRevision);
  const bound = revoked ? undefined : current;
  const now = useReviewTime(bound);
  const heading = useId();
  if (snapshot === undefined || !canReviewOrganization(session)) return null;

  const copy = labels[language];
  const valid = bound && bound.checkedAt <= now ? bound : undefined;
  const expired = valid && now - valid.checkedAt > organizationAccessMaxAge;
  const stale = valid && now - valid.directorySyncedAt > organizationAccessMaxAge;
  const status = review?.failure?.status === 401 || revoked ? "login" :
    !snapshot ? "denied" : !bound ? "changed" : !valid ? "denied" :
    expired ? "expired" : stale ? "stale" : "fresh";
  const timestamp = (time: number) => {
    const iso = new Date(time).toISOString();
    return <time dateTime={iso}>{iso.slice(0, 19).replace("T", " ")} UTC</time>;
  };

  return <section className="org-access" lang={language} aria-labelledby={heading} data-testid="organization-access">
    <h2 id={heading}>{copy.title}</h2>
    <p role="status" className="org-access__status" data-state={status} data-testid="organization-access-status">
      {copy[status]}
    </p>
    {valid && <div className="org-access__details">
      <p>{copy.synced} {timestamp(valid.directorySyncedAt)}</p>
      <p>{copy.checked} {timestamp(valid.checkedAt)}</p>
      <p data-testid="organization-access-actions">{stale ? copy.unavailable : copy.readOnly}</p>
    </div>}
    {valid && !expired && <ReviewRows
      key={JSON.stringify([valid.organizationId, valid.principalId, valid.scopeRevision])}
      snapshot={valid} language={language} />}
  </section>;
}
