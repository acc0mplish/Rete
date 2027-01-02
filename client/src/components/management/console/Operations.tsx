import type { ReactNode } from "react";
import type { ManagementSession, Inventory, LiveInventoryRequest } from "../contracts.ts";
import { GroupHealth } from "../GroupHealth.tsx";
import { MemberScopes } from "../MemberScopes.tsx";
import { TeamBookAudit } from "../TeamBookAudit.tsx";
import { ServiceAuditSummary } from "../ServiceAuditSummary.tsx";
import { EnrollmentAudit } from "../EnrollmentAudit.tsx";
import { AccessPanel } from "./AccessPanel.tsx";
import { ApprovalQueue } from "./ApprovalQueue.tsx";
import { GroupPolicies } from "./GroupPolicies.tsx";
import { Insights } from "./Insights.tsx";
import { ModuleReports } from "./ModuleReports.tsx";
import { TerminalWorkspace } from "./TerminalWorkspace.tsx";
import { Webhooks } from "./Webhooks.tsx";
import { ServiceOperations } from "../RelayAlerts.tsx";
import {
  IconGlobe, IconGrid, IconHistory, IconInfo, IconKey, IconMonitor,
  IconServer, IconShield, IconTerminal,
} from "../../Icons.tsx";
import "./operations.css";

export type OperationsProps = {
  route: string;
  session: ManagementSession;
  inventory: Inventory<LiveInventoryRequest>;
  ko: boolean;
  onRefresh: () => void;
};

type Pair = readonly [string, string];
type Meta = { t: Pair; c: Pair; i: ReactNode };
type T = (en: string, kr: string) => string;

const META = {
  groups: { t: ["Groups", "그룹"], c: ["Read-only view of group health and applied policy state.", "그룹 상태와 적용된 정책을 읽기 전용으로 확인합니다."], i: <IconGrid size={18} /> },
  members: { t: ["Members", "구성원"], c: ["Member scopes and team directory change history.", "구성원 범위와 팀 주소록 변경 이력입니다."], i: <IconKey size={18} /> },
  audit: { t: ["Audit", "감사"], c: ["Service, enrollment, and team directory change history.", "서비스, 등록, 팀 주소록 변경 이력입니다."], i: <IconHistory size={18} /> },
  analytics: { t: ["Analytics", "분석"], c: ["Accessible scope counts and group health comparison.", "접근 가능한 범위 현황과 그룹 상태 비교입니다."], i: <IconMonitor size={18} /> },
  modules: { t: ["Modules", "모듈"], c: ["Module report coverage for this session.", "이 세션의 모듈 보고 범위입니다."], i: <IconServer size={18} /> },
  terminal: { t: ["Terminal", "터미널"], c: ["Web remote CLI execution.", "웹 원격 CLI 실행."], i: <IconTerminal size={18} /> },
  approval: { t: ["Approval", "승인"], c: ["Admin OTP remote approval.", "관리자 OTP 원격 승인."], i: <IconShield size={18} /> },
  webhooks: { t: ["Webhooks", "웹훅"], c: ["Webhook configuration.", "웹훅 구성."], i: <IconGlobe size={18} /> },
  operations: { t: ["Operations", "운영"], c: ["Restricted operations area.", "제한된 운영 영역입니다."], i: <IconShield size={18} /> },
} as const;

function hasMethod(value: unknown, name: string): boolean {
  return typeof value === "object" && value !== null && typeof (value as Record<string, unknown>)[name] === "function";
}

function scopeCounts(root: unknown): { sites: number | null; groups: number | null } | null {
  if (typeof root !== "object" || root === null) return null;
  const scope = (root as { scope?: unknown }).scope;
  if (typeof scope !== "object" || scope === null) return null;
  const s = scope as { sites?: unknown; groups?: unknown };
  return { sites: Array.isArray(s.sites) ? s.sites.length : null, groups: Array.isArray(s.groups) ? s.groups.length : null };
}

function Shell({ meta, t, headed = true, children }: { meta: Meta; t: T; headed?: boolean; children: ReactNode }) {
  const title = t(meta.t[0], meta.t[1]);
  return (
    <section className="rete-ms rc-ops" aria-label={title}>
      {headed && (
        <header className="rc-ops-head">
          <span className="rc-ops-badge" aria-hidden="true">{meta.i}</span>
          <div className="rc-ops-heading">
            <h1 className="rc-ops-title">{title}</h1>
            <p className="rc-ops-context">{t(meta.c[0], meta.c[1])}</p>
          </div>
        </header>
      )}
      {children}
    </section>
  );
}

function OpsLink({ href, children }: { href: string; children: ReactNode }) {
  return <a className="rc-ops-link" href={href}>{children}</a>;
}

function Note({ children }: { children: ReactNode }) {
  return <p className="rc-ops-note"><span className="rc-ops-note-icon" aria-hidden="true"><IconInfo size={16} /></span><span>{children}</span></p>;
}

export function Operations({ route, session, inventory, ko, onRefresh }: OperationsProps) {
  const t: T = (en, kr) => (ko ? kr : en);
  const key = route.split("?")[0].split("/").filter(Boolean).pop() ?? "";
  const meta: Meta = key in META ? META[key as keyof typeof META] : META.operations;
  const allowed = session.principal.role === "admin" && Boolean(session.permissions.organization);
  const auth = { session, inventory, onAccessError: onRefresh };
  const counts = scopeCounts(inventory) ?? scopeCounts(session) ?? { sites: null, groups: null };
  const relayAvailable = hasMethod(inventory, "getRelayAlerts") || hasMethod(inventory, "getRelayIncidents") || hasMethod(inventory, "getRelayNotices");
  let content: ReactNode;

  if (!allowed) {
    content = (
      <div className="rc-ops-card rc-ops-denied" role="status">
        <p className="rc-ops-body"><strong>{t("Administrator access required.", "관리자 권한이 필요합니다.")}</strong> {t("Operations require an administrator session with organization permission.", "운영 화면은 조직 권한이 있는 관리자 세션에서만 열립니다.")}</p>
      </div>
    );
  } else if (key === "groups") {
    content = (
      <>
        <GroupPolicies ko={ko} onRefresh={onRefresh} />
        <details className="rc-ops-disclosure">
          <summary className="rc-ops-disclosure-summary">{t("Legacy group health — policy comparison", "기존 그룹 상태 — 정책 비교")}</summary>
          <div className="rc-ops-disclosure-body">
            <GroupHealth {...auth} canCompareGroups={true} />
          </div>
        </details>
      </>
    );
  } else if (key === "members") {
    content = (
      <>
        <AccessPanel ko={ko} onRefresh={onRefresh} />
        <Note><OpsLink href="#/console/teams">{t("Open team directory", "팀 디렉터리 열기")}</OpsLink></Note>
        <details className="rc-ops-disclosure">
          <summary className="rc-ops-disclosure-summary">{t("Member scopes — site and group access", "구성원 범위 — 사이트 및 그룹 접근")}</summary>
          <div className="rc-ops-disclosure-body">
            <MemberScopes {...auth} />
          </div>
        </details>
        <details className="rc-ops-disclosure">
          <summary className="rc-ops-disclosure-summary">{t("Team directory change history — teams and roles", "팀 주소록 변경 이력 — 팀 및 역할")}</summary>
          <div className="rc-ops-disclosure-body">
            <TeamBookAudit {...auth} />
          </div>
        </details>
      </>
    );
  } else if (key === "audit") {
    content = (
      <>
        <Insights ko={ko} mode="audit" />
        <details className="rc-ops-disclosure">
          <summary className="rc-ops-disclosure-summary">{t("Legacy audit records — service, enrollment, and team directory", "기존 감사 기록 — 서비스, 등록, 팀 주소록")}</summary>
          <div className="rc-ops-disclosure-body">
            {session.deviceAuditExportSupported === true
              ? <Note>{t("Per-device audit export is available in ", "기기별 감사 내보내기는 ")}<OpsLink href="#/manage/clients">{t("Clients", "클라이언트")}</OpsLink>.</Note>
              : <Note>{t("Per-device audit export is not supported in this session.", "이 세션에서는 기기별 감사 내보내기를 지원하지 않습니다.")}</Note>}
            <ServiceAuditSummary {...auth} />
            {session.enrollmentAuditSupported === true && <EnrollmentAudit {...auth} />}
            <TeamBookAudit {...auth} />
          </div>
        </details>
      </>
    );
  } else if (key === "analytics") {
    content = (
      <>
        <Insights ko={ko} mode="analytics" />
        <details className="rc-ops-disclosure">
          <summary className="rc-ops-disclosure-summary">{t("Legacy analytics — scope counts and group comparison", "기존 분석 — 범위 현황 및 그룹 비교")}</summary>
          <div className="rc-ops-disclosure-body">
            <div className="rc-ops-stats"><div className="rc-ops-stat"><span className="rc-ops-stat-label">{t("Accessible sites", "접근 가능한 사이트")}</span><strong className="rc-ops-stat-value">{counts.sites ?? "—"}</strong></div><div className="rc-ops-stat"><span className="rc-ops-stat-label">{t("Accessible groups", "접근 가능한 그룹")}</span><strong className="rc-ops-stat-value">{counts.groups ?? "—"}</strong></div></div>
            <Note>{t("Live host status and alerts are shown in ", "실시간 호스트 상태와 알림은 ")}<OpsLink href="#/console/monitoring">{t("Monitoring", "모니터링")}</OpsLink>.</Note>
            <GroupHealth {...auth} canCompareGroups={true} />
          </div>
        </details>
      </>
    );
  } else if (key === "modules") {
    content = <ModuleReports session={session} inventory={inventory} ko={ko} onRefresh={onRefresh} />;
  } else if (key === "approval") {
    content = <ApprovalQueue ko={ko} />;
  } else if (key === "terminal") {
    content = <TerminalWorkspace session={session} ko={ko} />;
  } else if (key === "webhooks") {
    content = (
      <>
        <Webhooks ko={ko} />
        {relayAvailable && (
          <details className="rc-ops-disclosure">
            <summary className="rc-ops-disclosure-summary">{t("Relay service operations — incidents and notices", "릴레이 서비스 운영 — 인시던트 및 공지")}</summary>
            <div className="rc-ops-disclosure-body">
              <ServiceOperations {...auth} sessionKey={session.scopeRevision} refreshVersion={0} onRelayIncidentAccessError={onRefresh} />
            </div>
          </details>
        )}
      </>
    );
  } else {
    content = <Note>{t("This operations section is not available. Open ", "이 운영 섹션은 사용할 수 없습니다. ")}<OpsLink href="#/console/monitoring">{t("Monitoring", "모니터링")}</OpsLink>.</Note>;
  }

  const headed = !(allowed && (key === "members" || key === "modules" || key === "groups" || key === "audit" || key === "analytics" || key === "approval" || key === "terminal" || key === "webhooks"));
  return <Shell meta={allowed ? meta : META.operations} t={t} headed={headed}>{content}</Shell>;
}
