import { useId } from "react";
import type { ReactNode } from "react";
import { OS_LABELS } from "./contracts.ts";
import type { DeviceOs, PlatformPreflight } from "./contracts.ts";

type Check = readonly [status: string, guidance?: string];

const unknown = ["미확인", "현장 기기에서 상태를 확인하세요."] as const;
const running = ["실행 중"] as const;

const space = {
  enough: ["충족"],
  insufficient: ["부족", "설치 위치의 여유 공간을 확보한 뒤 다시 확인하세요."],
  unknown: ["미확인", "설치 위치의 가용 공간을 현장에서 확인하세요."],
} satisfies Record<PlatformPreflight["space"], Check>;

const install = {
  system: ["시스템 설치"],
  user: ["사용자 설치"],
  unknown: ["미확인", "현장 기기에서 설치 범위를 확인하세요."],
} as const;

const service = {
  running,
  stopped: ["중지됨", "Windows 서비스 관리에서 Rete 서비스 상태와 오류를 확인하세요."],
  missing: ["서비스 없음", "시스템 설치가 완료됐는지 확인하세요."],
  "not-applicable": ["해당 없음", "사용자 설치는 로그인 세션에서 실행 상태를 확인하세요."],
  unknown,
} as const;

const tray = {
  running,
  stopped: ["중지됨", "로그인한 사용자 세션의 알림 영역에서 Rete 트레이를 확인하세요."],
  unknown,
} as const;

const windowsSession = {
  active: ["로그인 중"],
  "signed-out": ["로그인한 사용자 없음", "현장에서 사용자 로그인 후 Rete 트레이를 확인하세요."],
  unknown,
} as const;

const linuxSession = {
  x11: ["X11"],
  wayland: ["Wayland"],
  headless: ["그래픽 세션 없음", "현장에서 그래픽 데스크톱 세션에 로그인했는지 확인하세요."],
  unknown,
} as const;

function PermissionCheck({ field, label, status }: {
  field: "screen" | "input";
  label: string;
  status: "granted" | "denied" | "restart-required" | "unknown";
}) {
  const checks: Record<typeof status, Check> = {
    granted: ["허용됨"],
    denied: ["허용 안 됨", `시스템 설정의 개인정보 보호 및 보안에서 Rete의 ${label} 권한을 확인하세요.`],
    "restart-required": ["재실행 필요", `현장에서 ${label} 권한을 확인한 뒤 Rete를 종료하고 다시 실행하세요.`],
    unknown: ["미확인", `시스템 설정에서 Rete의 ${label} 권한을 확인하세요.`],
  };
  return <CheckField field={field} label={label} check={checks[status]} />;
}

function LinuxCheck({ field, label, status }: {
  field: "capture" | "input";
  label: string;
  status: "available" | "blocked" | "approval-required" | "unknown";
}) {
  const checks: Record<typeof status, Check> = {
    available: ["사용 가능으로 보고됨"],
    blocked: ["차단됨", `그래픽 세션에서 ${label}을 허용하는지 확인하세요.`],
    "approval-required": ["포털 승인 대기", `현장 사용자가 Wayland 데스크톱의 ${label} 승인 창을 확인해야 합니다.`],
    unknown,
  };
  return <CheckField field={field} label={label} check={checks[status]} />;
}

function CheckField({ field, label, check, suffix }: {
  field: string;
  label: string;
  check: Check;
  suffix?: string;
}) {
  const [status, guidance] = check;
  return (
    <>
      <dt>{label}</dt>
      <dd data-testid={`preflight-${field}`}>
        {status}{suffix}
        {guidance && <small className="mgmt-detail__timestamp">{guidance}</small>}
      </dd>
    </>
  );
}

function PlatformFields({ preflight }: { preflight: PlatformPreflight }) {
  if ("install" in preflight) {
    return (
      <>
        <CheckField field="install" label="설치 범위" check={install[preflight.install]} />
        <CheckField field="service" label="Windows 서비스" check={service[preflight.service]} />
        <CheckField field="tray" label="트레이" check={tray[preflight.tray]} />
        <CheckField field="session" label="사용자 로그인" check={windowsSession[preflight.session]} />
      </>
    );
  }
  if ("screen" in preflight) {
    return (
      <>
        <PermissionCheck field="screen" label="화면 기록" status={preflight.screen} />
        <PermissionCheck field="input" label="손쉬운 사용" status={preflight.input} />
      </>
    );
  }
  return (
    <>
      <CheckField field="session" label="그래픽 세션" check={linuxSession[preflight.session]} />
      <LinuxCheck field="capture" label="화면 캡처" status={preflight.capture} />
      <LinuxCheck field="input" label="입력 제어" status={preflight.input} />
    </>
  );
}

export function PlatformChecks({ os, preflight, historical, receivedAt }: {
  os: DeviceOs;
  preflight: PlatformPreflight;
  historical: boolean;
  receivedAt: ReactNode;
}) {
  const headingId = useId();
  return (
    <section className="mgmt-detail__section mgmt-detail__preflight" data-testid="platform-checks"
      aria-labelledby={headingId}>
      <h3 id={headingId}>설치 전 점검</h3>
      <p className="mgmt-detail__muted">실제 접속 가능 여부는 별도로 확인하세요.</p>
      {historical && (
        <p className="mgmt-detail__notice mgmt-detail__notice--warning">이전 보고의 점검 결과입니다.</p>
      )}
      <dl className="mgmt-detail__fields">
        <dt>운영체제</dt><dd>{OS_LABELS[os]}</dd>
        <dt>서버 수신 시각</dt><dd>{receivedAt}</dd>
        <dt>보고 도구 아키텍처</dt><dd>{preflight.arch === "other" ? "기타" : preflight.arch}</dd>
        <CheckField field="space" label="설치 공간" check={space[preflight.space]}
          suffix={` · 요구 공간 ${preflight.requiredMiB} MiB`} />
        <PlatformFields preflight={preflight} />
      </dl>
    </section>
  );
}
