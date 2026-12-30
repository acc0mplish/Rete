import type { Lang } from "../lib/i18n";
import type { WindowsLocalReadiness } from "../lib/windowsLocalReadiness";

export type ReadinessCopy = {
  title: string;
  scope: string;
  action: string;
  pending: string;
  error: string;
  expired: string;
  fields: {
    [K in keyof WindowsLocalReadiness]: {
      label: string;
      values: Record<WindowsLocalReadiness[K], string>;
    };
  };
};

export const windowsLocalReadinessCopy: Record<Lang, ReadinessCopy> = {
  en: {
    title: "Windows readiness",
    scope: "Check this device. Results are valid for 45 seconds from the start of the check.",
    action: "Check Windows readiness",
    pending: "Checking this device…",
    error: "Could not get local results. Retry in the Rete console on this device.",
    expired: "The result is out of date. Run the check again.",
    fields: {
      install: {
        label: "Installation",
        values: { system: "System-wide", user: "Current user", unknown: "Unknown. Verify the installation type and check again." },
      },
      service: {
        label: "Windows service",
        values: {
          running: "Running",
          stopped: "Stopped. Ask your administrator to review the Rete service.",
          "not-applicable": "Not applicable to a current-user installation.",
          unknown: "Unknown. Ask your administrator to verify the service if this is a system-wide installation.",
        },
      },
      tray: {
        label: "Rete tray",
        values: {
          running: "Registered by this app",
          unknown: "Registration unconfirmed. Check for the Rete tray icon and try again.",
        },
      },
      console: {
        label: "Active console session",
        values: {
          current: "Matches this app’s session",
          different: "Different from this app’s session. Run the check from Rete in the active console.",
          unknown: "Session match unconfirmed. Run the check again from the active console.",
        },
      },
      agent: {
        label: "Local agent connection",
        values: {
          connected: "Connected",
          disconnected: "Disconnected. Ask your administrator to check the local agent connection.",
          "not-applicable": "Not applicable to a current-user installation.",
          unknown: "Connection unconfirmed. Review the installation, service, tray, and console results before rechecking.",
        },
      },
    },
  },
  ko: {
    title: "Windows 준비 상태",
    scope: "이 기기의 상태를 확인합니다. 결과는 점검 시작부터 45초 동안 유효합니다.",
    action: "Windows 준비 상태 점검",
    pending: "이 기기를 점검하는 중…",
    error: "이 기기의 점검 결과를 가져오지 못했습니다. 이 기기의 Rete 콘솔에서 다시 시도하세요.",
    expired: "점검 결과가 만료되었습니다. 다시 점검하세요.",
    fields: {
      install: {
        label: "설치 범위",
        values: { system: "시스템 전체", user: "현재 사용자", unknown: "미확인. 설치 유형을 확인한 뒤 다시 점검하세요." },
      },
      service: {
        label: "Windows 서비스",
        values: {
          running: "실행 중",
          stopped: "중지됨. 관리자에게 Rete 서비스 확인을 요청하세요.",
          "not-applicable": "현재 사용자 설치에는 해당되지 않습니다.",
          unknown: "미확인. 시스템 전체 설치라면 관리자에게 서비스 확인을 요청하세요.",
        },
      },
      tray: {
        label: "Rete 트레이",
        values: {
          running: "이 앱에서 등록됨",
          unknown: "등록 미확인. Rete 트레이 아이콘을 확인한 뒤 다시 점검하세요.",
        },
      },
      console: {
        label: "활성 콘솔 세션",
        values: {
          current: "이 앱의 세션과 일치",
          different: "이 앱의 세션과 다름. 활성 콘솔의 Rete에서 다시 점검하세요.",
          unknown: "세션 일치 여부 미확인. 활성 콘솔에서 다시 점검하세요.",
        },
      },
      agent: {
        label: "로컬 에이전트 연결",
        values: {
          connected: "연결됨",
          disconnected: "연결 끊김. 관리자에게 로컬 에이전트 연결 확인을 요청하세요.",
          "not-applicable": "현재 사용자 설치에는 해당되지 않습니다.",
          unknown: "연결 미확인. 설치, 서비스, 트레이 및 콘솔 결과를 살펴본 뒤 다시 점검하세요.",
        },
      },
    },
  },
};
