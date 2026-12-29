import { useState } from "react";
import { observeMobileRole, projectMobileRole, type MobileRoleHistory } from "../../../management/mobileRole.ts";
import type {
  MobileRoleDisplay, MobileRoleDto, MobileRoleInput, MobileRoleKind, MobileRolePlatform, MobileRoleScope,
} from "../../../management/mobileRole.ts";
import "./mobileRole.css";

type Language = "ko" | "en";

type Copy = Readonly<{
  title: string;
  device: string;
  generation: string;
  platform: string;
  role: string;
  display: string;
  input: string;
  delayed: string;
  lastSeen: string;
  lastSeenMissing: string;
  clearedDenied: string;
  clearedUnavailable: string;
  clearedUnmatched: string;
  roles: Readonly<Record<MobileRoleKind, string>>;
  displays: Readonly<Record<MobileRoleDisplay, string>>;
  inputs: Readonly<Record<MobileRoleInput, string>>;
}>;

const PLATFORMS: Readonly<Record<MobileRolePlatform, string>> = { android: "Android", ios: "iOS" };

const KO: Copy = {
  title: "모바일 역할",
  device: "기기",
  generation: "등록 세대",
  platform: "플랫폼",
  role: "역할",
  display: "화면 공유",
  input: "입력",
  delayed: "보고 지연",
  lastSeen: "마지막 확인",
  lastSeenMissing: "마지막 확인 시각 없음",
  clearedDenied: "현재 범위에서 볼 수 있는 모바일 역할이 없습니다.",
  clearedUnavailable: "이 기기에 반환된 모바일 역할이 없습니다.",
  clearedUnmatched: "현재 기기와 등록 세대에 맞는 모바일 역할이 없습니다.",
  roles: { controller: "제어기", share: "화면 공유" },
  displays: {
    active: "활성", stopped: "종료됨", stale: "오래된 신호",
    unknown: "알 수 없음", "not-applicable": "해당 없음",
  },
  inputs: {
    enabled: "입력 허용", disabled: "입력 사용 안 함", "view-only": "보기 전용",
    unknown: "입력 상태 알 수 없음", "not-applicable": "해당 없음",
  },
};

const EN: Copy = {
  title: "Mobile role",
  device: "Device",
  generation: "Generation",
  platform: "Platform",
  role: "Role",
  display: "Screen share",
  input: "Input",
  delayed: "Report delayed",
  lastSeen: "Last seen",
  lastSeenMissing: "Last seen time unavailable",
  clearedDenied: "No mobile role is visible in the current scope.",
  clearedUnavailable: "No mobile role was returned for this device.",
  clearedUnmatched: "No mobile role matches this device and generation.",
  roles: { controller: "Controller", share: "Screen share" },
  displays: {
    active: "Active", stopped: "Stopped", stale: "Stale signal",
    unknown: "Unknown", "not-applicable": "Not applicable",
  },
  inputs: {
    enabled: "Input enabled", disabled: "Input disabled", "view-only": "View only",
    unknown: "Input unknown", "not-applicable": "Not applicable",
  },
};

const COPY: Readonly<Record<Language, Copy>> = { ko: KO, en: EN };

function utc(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

type Props = {
  readonly dto: MobileRoleDto | null;
  readonly scope: MobileRoleScope;
  readonly language?: Language;
};

export function MobileRole({ dto, scope, language = "ko" }: Props) {
  const copy = COPY[language];
  const incoming = projectMobileRole(dto, scope);
  const [history, setHistory] = useState<MobileRoleHistory>(() => ({ marks: new Map(), current: null }));
  const next = observeMobileRole(history, incoming);
  if (next !== history) setHistory(next);
  const role = next.current;

  if (!role) {
    const reason = !scope.allowed ? "denied" : dto == null ? "unavailable" : "unmatched";
    const message = reason === "denied" ? copy.clearedDenied
      : reason === "unavailable" ? copy.clearedUnavailable : copy.clearedUnmatched;
    return <section className="rete-mobile-role" aria-label={copy.title} data-testid="mobile-role"
      data-state="cleared" data-reason={reason}>
      <h2 className="rete-mobile-role__title">{copy.title}</h2>
      <p className="rete-mobile-role__empty" role="status" data-testid="mobile-role-empty">{message}</p>
    </section>;
  }

  const facts = [
    [copy.device, role.deviceId],
    [copy.generation, String(role.generation)],
    [copy.platform, PLATFORMS[role.platform]],
    [copy.role, copy.roles[role.role]],
    [copy.display, copy.displays[role.display]],
    [copy.input, copy.inputs[role.input]],
  ] as const;

  return <section className="rete-mobile-role" aria-label={copy.title} data-testid="mobile-role"
    data-state="accepted" data-device-id={role.deviceId} data-generation={String(role.generation)}
    data-role={role.role} data-display={role.display} data-input={role.input} data-delayed={String(role.delayed)}>
    <h2 className="rete-mobile-role__title">{copy.title}</h2>
    <dl className="rete-mobile-role__facts">
      {facts.map(([term, value]) => <div key={term}>
        <dt>{term}</dt>
        <dd data-testid={term === copy.input ? "mobile-role-input" : undefined}>{value}</dd>
      </div>)}
    </dl>
    {role.delayed && <p className="rete-mobile-role__delay" role="status" data-testid="mobile-role-delay">
      {copy.delayed}
    </p>}
    {(role.delayed || role.display === "stale") && <p className="rete-mobile-role__seen"
      data-testid="mobile-role-last-seen">
      {role.lastSeenAt === null ? copy.lastSeenMissing : <>
        {copy.lastSeen}{" "}
        <time dateTime={new Date(role.lastSeenAt).toISOString()}>{utc(role.lastSeenAt)}</time>
      </>}
    </p>}
  </section>;
}
