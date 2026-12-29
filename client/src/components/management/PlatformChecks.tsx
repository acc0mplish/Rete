import { useId, type ReactNode } from "react";
import { OS_LABELS, type DeviceOs, type PlatformPreflight } from "./contracts.ts";
import { linuxCaptureLabel } from "./linuxCapturePath.ts";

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
    denied: ["허용 안 됨", `현장에서 실행 중인 Rete 앱의 ${label} 권한을 다시 확인하세요. 앱에서 여전히 미확인으로 표시되면 시스템 설정 → 개인정보 보호 및 보안에서 해당 권한의 상태를 확인하세요.`],
    "restart-required": ["재실행 필요", `보고에 기록된 상태입니다. 현장에서 ${label} 권한을 다시 확인하세요. 현재 앱을 다시 실행해야 하는지는 이 보고로 판단할 수 없습니다.`],
    unknown: ["미확인", `현장에서 실행 중인 Rete 앱의 ${label} 권한을 확인하세요.`],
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
        <PermissionCheck field="input" label="입력 제어" status={preflight.input} />
      </>
    );
  }
  return (
    <>
      <CheckField field="session" label="그래픽 세션" check={linuxSession[preflight.session]} />
      <CheckField field="capture-path" label="화면 캡처 경로" check={[linuxCaptureLabel(preflight.capturePath)]} />
      <LinuxCheck field="capture" label="화면 캡처" status={preflight.capture} />
      <LinuxCheck field="input" label="입력 제어" status={preflight.input} />
    </>
  );
}

function macReportNext({ screen, input }: Extract<PlatformPreflight, { screen: string }>, historical: boolean) {
  if (historical) {
    return "이전 보고입니다. 현장 사용자가 현재 앱에서 두 권한을 수동으로 다시 확인하세요.";
  }
  if (screen === "restart-required" || input === "restart-required") {
    return "재실행 필요 상태가 보고됐습니다. 현장 사용자가 현재 앱에서 권한을 확인하고, 앱에서도 재실행이 필요하다고 표시되면 재실행한 뒤 수동으로 다시 확인하세요.";
  }
  if (screen !== "granted") {
    return "현장 사용자가 화면 기록 권한부터 확인한 뒤 입력 제어 권한을 확인하세요. 권한을 변경했다면 앱에서 수동으로 다시 확인하세요.";
  }
  if (input !== "granted") {
    return "현장 사용자가 입력 제어 권한을 확인하세요. 권한을 변경했다면 앱에서 수동으로 다시 확인하세요.";
  }
  return "두 권한이 허용된 것으로 보고됐습니다. 현재 상태가 필요하면 현장 사용자가 앱에서 수동으로 다시 확인하세요.";
}

function macSupportScope({ screen, input }: Extract<PlatformPreflight, { screen: string }>) {
  if (screen === "restart-required" || input === "restart-required") {
    return "재실행 후 판정";
  }
  if (screen !== "granted") {
    return "화면 시청·입력 조작 판단 보류";
  }
  if (input !== "granted") {
    return "화면 기록 허용 보고 · 입력 조작 판단 보류";
  }
  return "두 권한 허용 보고 · 잠금 상태와 접속 정책 별도 확인";
}

function windowsReportNext(preflight: Extract<PlatformPreflight, { install: string }>, historical: boolean) {
  if (historical) {
    return "이전 보고입니다. 현장에서 현재 설치 범위, 서비스, 사용자 로그인과 트레이 상태를 다시 확인하세요.";
  }
  if (preflight.install === "user") {
    return "사용자별 설치는 서비스 장애로 분류하지 않습니다. 현장에서 사용자 로그인과 Rete 트레이 상태를 확인하세요.";
  }
  if (preflight.install === "unknown") {
    return "설치 범위가 미확인입니다. 현장에서 사용자별 설치인지 시스템 설치인지 먼저 확인하세요.";
  }
  if (preflight.service === "stopped" || preflight.service === "missing") {
    return "시스템 설치의 Windows 서비스가 중지됐거나 없다고 보고됐습니다. 관리자가 현장 기기의 Windows 서비스 상태와 설치 상태를 확인하세요.";
  }
  return "현장에서 보고된 Windows 서비스, 사용자 로그인과 Rete 트레이 상태를 확인하세요.";
}

function linuxReportNext(preflight: Extract<PlatformPreflight, { capture: string }>, historical: boolean) {
  if (historical) {
    return "이전 보고입니다. 현장에서 현재 그래픽 세션과 화면 캡처·입력 제어 상태를 다시 확인하세요.";
  }
  if (preflight.session === "headless") {
    return "그래픽 세션이 없다고 보고됐습니다. 현장에서 그래픽 데스크톱에 로그인했는지 확인하세요.";
  }
  if (preflight.session === "x11") {
    return "X11 세션으로 보고됐습니다. 현장 X11 세션에서 화면 캡처와 입력 제어 상태를 확인하세요.";
  }
  if (preflight.session === "unknown") {
    return "그래픽 세션이 미확인입니다. 현장에서 세션 종류와 화면 캡처·입력 제어 상태를 확인하세요.";
  }

  const steps = [];
  if (preflight.capture === "approval-required") {
    steps.push("화면 캡처 포털 승인 대기 중입니다. 현장 사용자에게 화면 캡처 승인 창을 확인하도록 안내하세요.");
  }
  if (preflight.input === "approval-required") {
    steps.push("입력 제어 포털 승인 대기 중입니다. 현장 사용자에게 입력 제어 승인 창을 확인하도록 안내하세요.");
  }
  if (preflight.capture === "blocked" || preflight.input === "blocked") {
    steps.push(`차단으로 표시된 항목은 현장 ${preflight.capturePath === "wlr" ? "Wayland wlroots" : "Wayland"} 세션에서 해당 권한을 확인하세요.`);
  }
  if (preflight.capture === "unknown" || preflight.input === "unknown") {
    steps.push("미확인으로 표시된 항목은 현장 Wayland 세션에서 상태를 확인하세요.");
  }
  return steps.join(" ") || "화면 캡처와 입력 제어가 사용 가능으로 보고됐습니다. 현재 상태는 현장 Wayland 세션에서 확인하세요.";
}

function unattendedLimit(os: DeviceOs, preflight: PlatformPreflight) {
  if (os === "windows" && "install" in preflight) {
    let installation = "설치 범위가 미확인으로 보고됐습니다.";
    if (preflight.install === "user") {
      installation = "사용자별 설치로 보고됐으며 사용자 로그인 세션에서 실행 상태를 확인해야 합니다.";
    } else if (preflight.install === "system") {
      installation = `시스템 설치로 보고됐습니다. 보고된 Windows 서비스 상태는 ‘${service[preflight.service][0]}’입니다.`;
    }
    return `${installation} 로그인 전, 잠금 화면 및 UAC 보안 화면에서의 무인 지원 여부는 보고만으로 확정할 수 없습니다.`;
  }
  if (os === "macos" && "screen" in preflight) {
    return "화면 기록과 입력 제어 권한이 허용된 것으로 보고돼도 로그인 전이나 잠긴 세션에서 무인 지원이 가능한지는 판단할 수 없습니다.";
  }
  if (os === "linux" && "capture" in preflight) {
    return `보고된 그래픽 세션은 ‘${linuxSession[preflight.session][0]}’입니다. 세션 종류와 권한 보고만으로 그래픽 로그인 화면이나 잠긴 세션에서 무인 지원이 가능한지는 판단할 수 없습니다.`;
  }
  return null;
}

export function PlatformChecks({ os, preflight, historical, receivedAt }: {
  os: DeviceOs;
  preflight: PlatformPreflight;
  historical: boolean;
  receivedAt: ReactNode;
}) {
  const headingId = useId();
  const macPreflight = os === "macos" && "screen" in preflight ? preflight : null;
  const limit = unattendedLimit(os, preflight);
  return (
    <section className="mgmt-detail__section mgmt-detail__preflight" data-testid="platform-checks"
      aria-labelledby={headingId}>
      <h3 id={headingId}>설치 전 점검</h3>
      <p className="mgmt-detail__muted">실제 접속 가능 여부는 별도로 확인하세요.</p>
      {historical && (
        <p className="mgmt-detail__notice mgmt-detail__notice--warning">이전 보고의 점검 결과입니다.</p>
      )}
      {os === "windows" && "install" in preflight && (
        <p data-testid="windows-report-next" className="mgmt-detail__muted">
          {windowsReportNext(preflight, historical)}
          {" "}이 안내는 수동 점검용이며 자동 권한 상승이나 복구를 실행하지 않습니다.
        </p>
      )}
      {os === "linux" && "capture" in preflight && (
        <p data-testid="linux-report-next" className="mgmt-detail__muted">
          {linuxReportNext(preflight, historical)}
          {" "}Wayland 포털 승인 대기와 중계 연결 장애는 별도입니다.
          {" "}이 보고만으로 무인 지원 가능 여부를 판단할 수 없습니다.
        </p>
      )}
      {macPreflight && (
        <div data-testid="mac-local-guidance" className="mgmt-detail__muted">
          <p>
            아래 권한 상태는 마지막으로 수신한 보고에 기록된 값입니다.
            {historical && " 이전 보고이므로 현재 상태는 현장에서 다시 확인해야 합니다."}
          </p>
          <p>
            현장 사용자는 실행 중인 Rete 앱의 설정 → 이 기기에서 화면 기록과 입력 제어 권한을 확인할 수 있습니다.
            {" "}이 로컬 점검 결과는 조직에 자동 보고되지 않습니다.
            {" "}보고와 로컬 점검 결과만으로 무인 지원 가능 여부를 판단할 수 없습니다.
          </p>
          {!historical && macPreflight.screen === "granted" && macPreflight.input === "granted" && (
            <p>두 권한이 허용된 것으로 보고됐어도 현재 앱의 상태가 필요하면 현장에서 다시 확인하세요.</p>
          )}
          <p data-testid="mac-report-next">
            {macReportNext(macPreflight, historical)}
            {" "}관리자 화면의 동작으로 현장 기기의 로컬 점검이 실행되지 않습니다.
          </p>
        </div>
      )}
      {macPreflight && !historical && (
        <p data-testid="mac-support-scope" className="mgmt-detail__muted">{macSupportScope(macPreflight)}</p>
      )}
      {limit && (
        <p data-testid="unattended-limit" className="mgmt-detail__muted">
          {limit}
          {historical && " 이전 보고이므로 현장에서 최신 점검이 필요합니다."}
          {" "}접속 직전 현장 상태와 정책을 다시 확인하세요. 자동 잠금 해제는 지원하지 않습니다.
        </p>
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
