import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { REGISTRY, type ModuleManifest } from "../../../generated/moduleRegistry.ts";
import { IconInfo, IconRefresh, IconSearch, IconShield, IconWarn } from "../../Icons.tsx";
import { ConsoleError, useConsoleApi } from "./consoleApi.tsx";
import "./moduleCatalog.css";

type ModuleState = {
  id: string;
  enabled: boolean;
  enforced: boolean;
  personal: boolean | null;
  effective: boolean;
  reason: string | null;
};
type RndStatus = "existing-parent" | "ux-candidate" | "proposed";
type RndEntry = { github: number; module: string; status: RndStatus };
type CatalogData = { version: number; items: ModuleState[]; rnd: RndEntry[] };
type FailureKind = "forbidden" | "missing" | "invalid" | "policy" | "error";
type Failure = { kind: FailureKind; status?: number; code?: string };
type Notice = { kind: "success" | "conflict" | "info"; text: string };
type ChangeKind = "enabled" | "enforced" | "personal";
type RequestKind = ChangeKind | "personalReset" | "policyReset";
type ConfirmRequest = {
  kind: RequestKind;
  id: string | null;
  value: boolean | null;
  name: string;
  title: string;
  body: string;
  confirmLabel: string;
  danger: boolean;
};
type Tab = "all" | "production" | "beta" | "development" | "official" | "reasons";
type Row = {
  id: string;
  manifest: ModuleManifest | null;
  state: ModuleState | null;
  issues: number[];
  proposal: RndEntry | null;
};
type Guard = { allowed: true } | { allowed: false; message: string };
type ReasonSource = "entitlement" | "runtime" | "dependency" | "conflict" | "permission" | "policy" | "other";
type ReasonInfo = { source: ReasonSource; labelEn: string; labelKo: string };

const txt = (ko: boolean, en: string, koText: string): string => (ko ? koText : en);

const MODULE_LABELS: Record<string, { en: string; ko: string }> = {
  "core.proto": { en: "Protocol core", ko: "프로토콜 코어" },
  "core.link": { en: "Link core", ko: "링크 코어" },
  "core.host": { en: "Host core", ko: "호스트 코어" },
  "core.controller": { en: "Controller core", ko: "컨트롤러 코어" },
  "core.identity": { en: "Identity core", ko: "신원 코어" },
  "core.input": { en: "Input core", ko: "입력 코어" },
  "core.capture-encode": { en: "Capture & encode core", ko: "캡처·인코딩 코어" },
  "core.ui-shell": { en: "UI shell core", ko: "UI 셸 코어" },
  "usb.dock": { en: "USB dock", ko: "USB 도크" },
  "codec.riv": { en: "Riv codec", ko: "Riv 코덱" },
  "media.opus": { en: "Opus audio", ko: "Opus 오디오" },
  "display.topology": { en: "Display topology", ko: "디스플레이 토폴로지" },
  "clipboard.backend": { en: "Clipboard backend", ko: "클립보드 백엔드" },
  "session.diagnostics": { en: "Session diagnostics", ko: "세션 진단" },
  "media.metal-decode": { en: "Metal decode", ko: "Metal 디코딩" },
  "media.audio": { en: "Audio", ko: "오디오" },
  "media.mic": { en: "Microphone", ko: "마이크" },
  "media.camera": { en: "Camera", ko: "카메라" },
  "input.gamepad": { en: "Gamepad", ko: "게임패드" },
  "display.virtual": { en: "Virtual display", ko: "가상 디스플레이" },
  "display.privacy": { en: "Privacy display", ko: "개인정보 보호 디스플레이" },
  "display.extension": { en: "Display extension", ko: "디스플레이 확장" },
  "app.remote": { en: "Remote app", ko: "원격 앱" },
  "session.annotation": { en: "Session annotation", ko: "세션 주석" },
  "clipboard.text-image": { en: "Clipboard text & image", ko: "클립보드 텍스트·이미지" },
  "clipboard.files": { en: "Clipboard files", ko: "클립보드 파일" },
  terminal: { en: "Terminal", ko: "터미널" },
  "session.view-only": { en: "View-only session", ko: "보기 전용 세션" },
  "session.device-action": { en: "Device action session", ko: "장치 작업 세션" },
  "session.host-mute": { en: "Host mute", ko: "호스트 음소거" },
  "session.direct": { en: "Direct session", ko: "직접 세션" },
  "console.web": { en: "Web console", ko: "웹 콘솔" },
  "console.tv": { en: "TV console", ko: "TV 콘솔" },
  "devices.address-book": { en: "Device address book", ko: "장치 주소록" },
  "system.update": { en: "System update", ko: "시스템 업데이트" },
  "system.tray": { en: "System tray", ko: "시스템 트레이" },
  "system.autostart": { en: "Autostart", ko: "자동 시작" },
  "system.wallpaper": { en: "Wallpaper", ko: "배경 화면" },
  "system.popout": { en: "Pop-out", ko: "팝아웃" },
  "system.awdl": { en: "AWDL", ko: "AWDL" },
  "system.power": { en: "Power", ko: "전원" },
  "host.winsvc": { en: "Windows service", ko: "Windows 서비스" },
  "system.maintenance": { en: "Maintenance", ko: "유지보수" },
  "platform.capture-backends": { en: "Capture backends", ko: "캡처 백엔드" },
  "server.relay": { en: "Relay server", ko: "릴레이 서버" },
  "server.codes": { en: "Codes server", ko: "코드 서버" },
  "server.limits": { en: "Limits server", ko: "제한 서버" },
  "server.web-console": { en: "Web console server", ko: "웹 콘솔 서버" },
  "account.fleet": { en: "Fleet account", ko: "플릿 계정" },
  "policy.org": { en: "Organization policy", ko: "조직 정책" },
  "audit.collect": { en: "Audit collection", ko: "감사 수집" },
  "files.manager": { en: "File manager", ko: "파일 관리자" },
  "automation.cli": { en: "CLI automation", ko: "CLI 자동화" },
  "automation.mcp": { en: "MCP automation", ko: "MCP 자동화" },
  "net.port-forward": { en: "Port forwarding", ko: "포트 포워딩" },
  "session.recording": { en: "Session recording", ko: "세션 녹화" },
  "ops.wall": { en: "Operations wall", ko: "운영 월" },
  "ops.power": { en: "Operations power", ko: "운영 전원" },
  "relay.managed": { en: "Managed relay", ko: "관리형 릴레이" },
  "agent.headless": { en: "Headless agent", ko: "헤드리스 에이전트" },
  "ui.branding": { en: "UI branding", ko: "UI 브랜딩" },
};

const KIND_LABELS: Record<string, { en: string; ko: string }> = {
  Core: { en: "Core", ko: "코어" },
  Shared: { en: "Shared", ko: "공유" },
  Optional: { en: "Optional", ko: "선택" },
  Platform: { en: "Platform", ko: "플랫폼" },
  Server: { en: "Server", ko: "서버" },
  Unknown: { en: "Other", ko: "기타" },
};
const KIND_ORDER = ["Core", "Shared", "Optional", "Platform", "Server", "Unknown"] as const;
const RND_STATUSES: readonly RndStatus[] = ["existing-parent", "ux-candidate", "proposed"];
const RND_STATUS_LABELS: Record<Exclude<RndStatus, "existing-parent">, { en: string; ko: string }> = {
  "ux-candidate": { en: "UX candidate", ko: "UX 후보" },
  proposed: { en: "Proposed", ko: "제안" },
};
const ISSUE_BASE = "https://github.com/acc0mplish/Rete/issues/";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseState = (value: unknown): ModuleState | null => {
  if (!isRecord(value)) return null;
  const { id, enabled, enforced, personal, effective, reason } = value;
  if (typeof id !== "string" || id.trim().length === 0) return null;
  if (typeof enabled !== "boolean" || typeof enforced !== "boolean" || typeof effective !== "boolean") return null;
  if (personal !== null && typeof personal !== "boolean") return null;
  if (reason !== null && typeof reason !== "string") return null;
  return { id, enabled, enforced, personal, effective, reason };
};

const parseRnd = (value: unknown): RndEntry | null => {
  if (!isRecord(value)) return null;
  const { github, module: moduleId, status } = value;
  if (typeof github !== "number" || !Number.isInteger(github) || github <= 0) return null;
  if (typeof moduleId !== "string" || moduleId.trim().length === 0) return null;
  if (typeof status !== "string" || !RND_STATUSES.includes(status as RndStatus)) return null;
  return { github, module: moduleId, status: status as RndStatus };
};

const parseCatalog = (value: unknown): CatalogData | null => {
  if (!isRecord(value)) return null;
  const { version, items, rnd } = value;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 0) return null;
  if (!Array.isArray(items)) return null;
  const parsed: ModuleState[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const state = parseState(item);
    if (!state || seen.has(state.id)) return null;
    seen.add(state.id);
    parsed.push(state);
  }
  const parsedRnd: RndEntry[] = [];
  if (rnd !== undefined) {
    if (!Array.isArray(rnd)) return null;
    for (const entry of rnd) {
      const parsedEntry = parseRnd(entry);
      if (!parsedEntry) return null;
      parsedRnd.push(parsedEntry);
    }
  }
  return { version, items: parsed, rnd: parsedRnd };
};

const readConsoleError = (error: unknown): { status: number | null; code: string | null } => {
  if (error instanceof ConsoleError) return { status: error.status, code: error.code };
  return { status: null, code: null };
};

const normalizeCode = (code: string | null | undefined): string =>
  code?.trim().toLocaleLowerCase().replace(/[\s-]+/g, "_") ?? "";

const AUTH_CODES: ReadonlySet<string> = new Set([
  "unauthorized",
  "unauthenticated",
  "forbidden",
  "stale_session",
  "stale_scope",
  "session_stale",
  "scope_stale",
]);

const isStaleRevisionCode = (code: string | null | undefined): boolean => {
  const value = normalizeCode(code);
  return value === "stale_revision"
    || value === "revision_stale"
    || value === "stale_version"
    || value.endsWith("_stale_revision");
};

const classifyFailure = (error: unknown): Failure => {
  const { status, code } = readConsoleError(error);
  const normalizedCode = normalizeCode(code);
  if (status === 401 || status === 403 || AUTH_CODES.has(normalizedCode)) {
    return { kind: "forbidden", status: status ?? undefined, code: code ?? undefined };
  }
  if (status === 404 || normalizedCode === "not_found" || normalizedCode === "method_not_found" || normalizedCode === "unavailable") {
    return { kind: "missing", status: status ?? undefined, code: code ?? undefined };
  }
  return { kind: "error", status: status ?? undefined, code: code ?? undefined };
};

const failureMessage = (failure: Failure, ko: boolean, area: "load" | "action"): string => {
  const suffix = failure.status !== undefined
    ? ` (${failure.status}${failure.code ? ` · ${failure.code}` : ""})`
    : failure.code ? ` (${failure.code})` : "";
  switch (failure.kind) {
    case "forbidden":
      return area === "action"
        ? txt(ko, `You do not have permission to change module policy${suffix}.`, `모듈 정책을 변경할 권한이 없습니다${suffix}.`)
        : txt(ko, `You do not have permission to view module policy${suffix}.`, `모듈 정책을 볼 권한이 없습니다${suffix}.`);
    case "missing":
      return txt(ko, `The module policy endpoint is not available here${suffix}. Current device feature reports remain available below.`, `이 환경에서는 모듈 정책 엔드포인트를 사용할 수 없습니다${suffix}. 아래의 현재 장치 기능 리포트는 계속 사용할 수 있습니다.`);
    case "invalid":
      return txt(ko, "The module policy response was not in the expected format.", "모듈 정책 응답 형식이 올바르지 않습니다.");
    case "policy": {
      const code = normalizeCode(failure.code);
      if (/lock|immutable|not_optional|non_optional|entitlement|manifest/.test(code)) {
        return txt(
          ko,
          `The server rejected the change because this module is locked and cannot be updated by organization policy${suffix}.`,
          `서버가 이 모듈을 잠금 상태로 처리하여 조직 정책으로 변경할 수 없습니다${suffix}.`,
        );
      }
      if (/depend|prereq|requires?/.test(code)) {
        return txt(
          ko,
          `The server rejected the change because a module dependency is not satisfied${suffix}.`,
          `모듈 의존성이 충족되지 않아 서버가 변경을 거부했습니다${suffix}.`,
        );
      }
      if (/force|enforc/.test(code)) {
        return txt(
          ko,
          `The server rejected the change because this module is forced by policy${suffix}.`,
          `조직 정책상 강제된 모듈이어서 서버가 변경을 거부했습니다${suffix}.`,
        );
      }
      return txt(
        ko,
        `The server rejected this module policy change${suffix}. Review the module state and try again.`,
        `서버가 이 모듈 정책 변경을 거부했습니다${suffix}. 모듈 상태를 확인한 뒤 다시 시도하세요.`,
      );
    }
    default:
      return area === "action"
        ? txt(ko, `Could not update module policy${suffix}.`, `모듈 정책을 변경하지 못했습니다${suffix}.`)
        : txt(ko, `Could not load module policy${suffix}.`, `모듈 정책을 불러오지 못했습니다${suffix}.`);
  }
};

const reasonText = (state: ModuleState | null): string | null => {
  const value = state?.reason;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
};

const classifyReason = (reason: string | null): ReasonInfo | null => {
  if (!reason) return null;
  const value = reason.toLocaleLowerCase();
  if (/entitle|licen[cs]e|subscription|billing|quota|\bplan\b/.test(value)) {
    return { source: "entitlement", labelEn: "Entitlement", labelKo: "권한/라이선스" };
  }
  if (/runtime|capabilit|platform|unsupported|hardware|driver|device|host/.test(value)) {
    return { source: "runtime", labelEn: "Host/runtime capability", labelKo: "호스트·런타임 기능" };
  }
  if (/permission|consent|approval/.test(value)) {
    return { source: "permission", labelEn: "Permission", labelKo: "권한 동의" };
  }
  if (/depend|prerequisite|requires?/.test(value)) {
    return { source: "dependency", labelEn: "Dependency", labelKo: "의존 모듈" };
  }
  if (/conflict/.test(value)) {
    return { source: "conflict", labelEn: "Conflict", labelKo: "충돌" };
  }
  if (/polic|denied|disabled|forbidden|admin|restrict/.test(value)) {
    return { source: "policy", labelEn: "Policy", labelKo: "정책" };
  }
  return { source: "other", labelEn: "Server reason", labelKo: "서버 사유" };
};

const humanize = (id: string): string =>
  id.split(/[._-]+/).filter(Boolean).map((part) => {
    if (part === "ui") return "UI";
    if (part === "cli") return "CLI";
    if (part === "mcp") return "MCP";
    if (part === "usb") return "USB";
    if (part === "tv") return "TV";
    if (part === "awdl") return "AWDL";
    if (part === "riv") return "Riv";
    if (part === "opus") return "Opus";
    if (part === "metal") return "Metal";
    return part.charAt(0).toLocaleUpperCase() + part.slice(1);
  }).join(" ");

const moduleName = (id: string, manifest: ModuleManifest | null, ko: boolean): string => {
  if (!manifest) return id;
  const label = MODULE_LABELS[id];
  return label ? (ko ? label.ko : label.en) : humanize(id);
};

const proposalName = (id: string, ko: boolean): string => {
  const label = MODULE_LABELS[id];
  return label ? (ko ? label.ko : label.en) : humanize(id);
};

const rndStatusLabel = (status: RndStatus, ko: boolean): string => {
  if (status === "existing-parent") return txt(ko, "Existing module", "기존 모듈");
  const label = RND_STATUS_LABELS[status];
  return ko ? label.ko : label.en;
};

const kindLabel = (kind: string, ko: boolean): string => {
  const label = KIND_LABELS[kind] ?? KIND_LABELS.Unknown;
  return ko ? label.ko : label.en;
};

const PROTECTED_MODULE_IDS: ReadonlySet<string> = (() => {
  const protectedIds = new Set<string>();
  for (const manifest of REGISTRY) {
    if (manifest.kind !== "Optional") protectedIds.add(manifest.id);
  }
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const manifest of REGISTRY) {
      if (!protectedIds.has(manifest.id)) continue;
      for (const dependency of manifest.dependsOn) {
        if (!protectedIds.has(dependency.module)) {
          protectedIds.add(dependency.module);
          expanded = true;
        }
      }
    }
  }
  return protectedIds;
})();

const isRequiredModule = (row: Row): boolean =>
  PROTECTED_MODULE_IDS.has(row.id);

const hasEntitlement = (manifest: ModuleManifest): boolean => {
  const raw: unknown = manifest;
  if (!isRecord(raw)) return false;
  const value = raw.entitlement;
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return Boolean(value);
};

const immutableReason = (row: Row, ko: boolean): string | null => {
  if (!row.manifest) {
    return txt(ko, "Locked: module metadata is missing, so policy changes are unavailable.", "잠금: 모듈 메타데이터가 없어 정책 변경을 사용할 수 없습니다.");
  }
  if (row.manifest.kind !== "Optional") {
    return txt(ko, "Locked: the server only allows policy changes for optional modules.", "잠금: 서버는 선택(Optional) 모듈만 정책 변경을 허용합니다.");
  }
  if (hasEntitlement(row.manifest)) {
    return txt(ko, "Locked: this module has an entitlement, so policy changes are disabled.", "잠금: 이 모듈에는 권한(entitlement)이 있어 정책 변경을 사용할 수 없습니다.");
  }
  return null;
};

const enforcedDisableMessage = (ko: boolean): string =>
  txt(ko, "Stop enforcing this module before disabling it for the organization.", "조직 사용을 끄려면 먼저 이 모듈의 조직 강제를 해제하세요.");

const ORG_BLOCKING_REASONS = new Set<ReasonSource>(["dependency", "entitlement", "runtime", "conflict", "permission"]);

const effectiveForOrg = (state: ModuleState): boolean => {
  if (!state.enabled) return false;
  if (state.effective) return true;
  if (state.personal !== false) return false;
  const block = classifyReason(reasonText(state));
  return block === null || !ORG_BLOCKING_REASONS.has(block.source);
};

const guardChange = (row: Row, kind: ChangeKind, value: boolean | null, ko: boolean): Guard => {
  const { state } = row;
  if (!state) {
    return { allowed: false, message: txt(ko, "Policy state is unavailable for this module.", "이 모듈의 정책 상태를 사용할 수 없습니다.") };
  }
  const locked = immutableReason(row, ko);
  if (locked !== null) return { allowed: false, message: locked };
  const required = isRequiredModule(row);
  const block = classifyReason(reasonText(state));
  if (kind === "enabled") {
    if (value === true) {
      if (block?.source === "entitlement") {
        return { allowed: false, message: txt(ko, "Entitlement is missing. Enabling policy cannot grant an entitlement.", "권한/라이선스가 없습니다. 정책을 켜도 권한이 부여되지는 않습니다.") };
      }
      if (block?.source === "runtime") {
        return { allowed: false, message: txt(ko, "A host/runtime capability is disabled. Organization policy cannot override it.", "호스트·런타임 기능이 비활성화되어 조직 정책으로 덮어쓸 수 없습니다.") };
      }
      return { allowed: true };
    }
    if (value === false && state.enforced) {
      return { allowed: false, message: enforcedDisableMessage(ko) };
    }
    if (value === false && required) {
      return { allowed: false, message: txt(ko, "Required modules cannot be disabled.", "필수 모듈은 비활성화할 수 없습니다.") };
    }
    return { allowed: true };
  }
  if (kind === "enforced") {
    if (value !== true) return { allowed: true };
    if (!state.enabled) {
      return { allowed: false, message: txt(ko, "Enable this module for the organization before enforcing it.", "조직 강제를 켜려면 먼저 이 모듈을 조직에서 사용하도록 설정해야 합니다.") };
    }
    if (!effectiveForOrg(state)) {
      if (block?.source === "dependency") {
        return { allowed: false, message: txt(ko, "A dependency is not effective for the organization. Resolve it before enforcing this module.", "의존 모듈이 조직에서 유효하지 않습니다. 이 모듈을 강제하기 전에 해결하세요.") };
      }
      return { allowed: false, message: txt(ko, "This module is not effective for the organization yet. Resolve blockers before enforcing it.", "이 모듈은 아직 조직에서 유효하지 않습니다. 차단 사유를 해결한 뒤 강제하세요.") };
    }
    return { allowed: true };
  }
  if (!state.enabled) {
    return { allowed: false, message: txt(ko, "Personal override is unavailable while the module is disabled for the organization.", "모듈이 조직에서 사용 안 함인 동안에는 개인 재정의를 사용할 수 없습니다.") };
  }
  if (state.enforced) {
    return { allowed: false, message: txt(ko, "Personal override is inactive while organization enforcement is on.", "조직 강제가 켜져 있는 동안에는 개인 재정의가 적용되지 않습니다.") };
  }
  if (value === null) {
    if (state.personal === null) {
      return { allowed: false, message: txt(ko, "There is no personal override to reset.", "초기화할 개인 재정의가 없습니다.") };
    }
    return { allowed: true };
  }
  if (value === true) {
    if (block?.source === "entitlement") {
      return { allowed: false, message: txt(ko, "Entitlement is missing. A personal override cannot grant an entitlement.", "권한/라이선스가 없습니다. 개인 재정의로 권한을 부여할 수 없습니다.") };
    }
    if (block?.source === "runtime") {
      return { allowed: false, message: txt(ko, "A host/runtime capability is disabled. A personal override cannot override it.", "호스트·런타임 기능이 비활성화되어 개인 재정의로 덮어쓸 수 없습니다.") };
    }
    return { allowed: true };
  }
  if (required) {
    return { allowed: false, message: txt(ko, "Required modules cannot be turned off.", "필수 모듈은 끌 수 없습니다.") };
  }
  return { allowed: true };
};

const blockShort = (block: ReasonInfo | null, ko: boolean): string => {
  if (block?.source === "entitlement") return txt(ko, "Blocked: entitlement missing", "차단: 권한/라이선스 없음");
  if (block?.source === "runtime") return txt(ko, "Blocked: host/runtime disabled", "차단: 호스트·런타임 비활성");
  return txt(ko, "Blocked by server", "서버에서 차단됨");
};

const formatEnabled = (value: boolean | undefined, ko: boolean): string => {
  if (value === undefined) return "—";
  return value ? txt(ko, "On", "켜짐") : txt(ko, "Off", "꺼짐");
};

const formatPersonal = (value: boolean | null | undefined, ko: boolean): string => {
  if (value === undefined) return "—";
  if (value === null) return txt(ko, "Follow org", "조직 따름");
  return value ? txt(ko, "On", "켜짐") : txt(ko, "Off", "꺼짐");
};

const buildConfirm = (row: Row, kind: ChangeKind, value: boolean, ko: boolean): ConfirmRequest => {
  const name = moduleName(row.id, row.manifest, ko);
  const label = `${name} (${row.id})`;
  if (kind === "enabled") {
    return value
      ? {
          kind, id: row.id, value: true, name, danger: false,
          title: txt(ko, `Enable ${label} for the organization?`, `"${label}" 모듈을 조직에서 사용할까요?`),
          body: txt(ko, "Organization enable applies to members according to effective priority. Runtime, entitlement, dependency, or conflict blockers can still keep the module not effective.", "조직 사용 설정은 유효 우선순위에 따라 구성원에게 적용됩니다. 런타임·권한·의존성·충돌 차단 사유가 있으면 계속 적용되지 않을 수 있습니다."),
          confirmLabel: txt(ko, "Enable", "사용"),
        }
      : {
          kind, id: row.id, value: false, name, danger: true,
          title: txt(ko, `Disable ${label} for the organization?`, `"${label}" 모듈을 조직에서 사용 안 함으로 할까요?`),
          body: txt(
            ko,
            "Disabling this module for the organization clears personal values for every member in scope for this module. Members following organization policy will lose it unless a higher-priority rule applies.",
            "이 모듈을 조직에서 사용 안 함으로 설정하면 적용 범위 내 모든 구성원의 이 모듈 개인 설정 값이 지워집니다. 조직 정책을 따르는 구성원은 더 높은 우선순위 규칙이 없다면 이 모듈을 사용할 수 없게 됩니다.",
          ),
          confirmLabel: txt(ko, "Disable", "사용 안 함"),
        };
  }
  if (kind === "enforced") {
    return value
      ? {
          kind, id: row.id, value: true, name, danger: false,
          title: txt(ko, `Enforce ${label} for the organization?`, `"${label}" 모듈을 조직에서 강제할까요?`),
          body: txt(ko, "Organization enforcement takes precedence over personal overrides. Blocked host/runtime or entitlement states still apply.", "조직 강제 설정은 개인 재정의보다 우선합니다. 호스트·런타임 또는 권한 차단은 그대로 적용됩니다."),
          confirmLabel: txt(ko, "Enforce", "강제"),
        }
      : {
          kind, id: row.id, value: false, name, danger: false,
          title: txt(ko, `Stop enforcing ${label}?`, `"${label}" 모듈 강제를 해제할까요?`),
          body: txt(
            ko,
            "Releasing enforcement restores personal values as returned by the revised server policy. Non-enforced organization policy applies again, and blocked host/runtime or entitlement states still apply.",
            "강제를 해제하면 개인 설정 값이 변경된 서버 정책이 반환하는 대로 복원됩니다. 강제가 아닌 조직 정책이 다시 적용되며, 호스트·런타임·권한 차단은 그대로 적용됩니다.",
          ),
          confirmLabel: txt(ko, "Stop enforcing", "강제 해제"),
        };
  }
  return value
    ? {
        kind, id: row.id, value: true, name, danger: false,
        title: txt(ko, `Set personal override on for ${label}?`, `"${label}" 모듈의 개인 재정의를 켤까요?`),
        body: txt(ko, "Applies only to you. Organization enforcement and blocked host/runtime or entitlement states still take priority.", "본인에게만 적용됩니다. 조직 강제와 호스트·런타임·권한 차단은 여전히 우선합니다."),
        confirmLabel: txt(ko, "Set on", "켜기"),
      }
    : {
        kind, id: row.id, value: false, name, danger: false,
        title: txt(ko, `Set personal override off for ${label}?`, `"${label}" 모듈의 개인 재정의를 끌까요?`),
        body: txt(ko, "Applies only to you. This cannot disable a required core module or override missing runtime/entitlement capabilities.", "본인에게만 적용됩니다. 필수 코어 모듈을 끄거나 누락된 런타임·권한을 덮어쓸 수는 없습니다."),
        confirmLabel: txt(ko, "Set off", "끄기"),
      };
};

type RowProps = {
  row: Row;
  ko: boolean;
  personalOnly: boolean;
  controlsDisabled: boolean;
  onToggle: (row: Row, kind: ChangeKind, value: boolean) => void;
  onResetPersonal: (row: Row) => void;
  onRetry: () => void;
};

function ModuleRow({ row, ko, personalOnly, controlsDisabled, onToggle, onResetPersonal, onRetry }: RowProps) {
  const { manifest, state, proposal } = row;
  const required = isRequiredModule(row);
  const name = proposal ? proposalName(row.id, ko) : moduleName(row.id, manifest, ko);
  const reason = reasonText(state);
  const block = classifyReason(reason);
  const lockedReason = immutableReason(row, ko);
  const unavailable = txt(ko, "Policy state unavailable", "정책 상태 없음");
  const enableNext = state ? !state.enabled : false;
  const enableGuard = guardChange(row, "enabled", enableNext, ko);
  const enforceNext = state ? !state.enforced : false;
  const enforceGuard = guardChange(row, "enforced", enforceNext, ko);
  const personalNext = state ? state.personal !== true : false;
  const personalGuard = guardChange(row, "personal", personalNext, ko);
  const resetGuard = guardChange(row, "personal", null, ko);
  const enableDisabled = controlsDisabled || !state || !enableGuard.allowed;
  const enforceDisabled = controlsDisabled || !state || !enforceGuard.allowed;
  const personalDisabled = controlsDisabled || !state || !personalGuard.allowed;
  const resetPersonalDisabled = controlsDisabled || !state || state.personal === null || !resetGuard.allowed;
  const safeId = row.id.replace(/[^a-zA-Z0-9_-]/g, "-");
  const enableHintId = `rc-cat-enable-hint-${safeId}`;
  const enforceHintId = `rc-cat-enforce-hint-${safeId}`;
  const personalHintId = `rc-cat-personal-hint-${safeId}`;
  const resetHintId = `rc-cat-reset-hint-${safeId}`;
  let enableHint: string | null = null;
  if (!state) enableHint = unavailable;
  else if (lockedReason !== null) enableHint = lockedReason;
  else if (state.enforced && enableNext === false && !enableGuard.allowed) enableHint = enableGuard.message;
  else if (required && state.enabled) enableHint = txt(ko, "Required — cannot be disabled", "필수 — 비활성화 불가");
  else if (!enableGuard.allowed) enableHint = blockShort(block, ko);
  else if (required && !state.enabled) enableHint = txt(ko, "Required module is off — enable to restore", "필수 모듈이 꺼져 있음 — 켜서 복원");
  let enforceHint: string | null = null;
  if (!state) enforceHint = unavailable;
  else if (lockedReason !== null) enforceHint = lockedReason;
  else if (!enforceGuard.allowed) enforceHint = enforceGuard.message;
  let personalHint: string | null = null;
  if (!state) personalHint = unavailable;
  else if (lockedReason !== null) personalHint = lockedReason;
  else if (!state.enabled) personalHint = txt(ko, "Inactive: module is disabled for the organization", "비활성: 조직에서 모듈 사용 안 함");
  else if (state.enforced) personalHint = txt(ko, "Inactive: organization enforced", "비활성: 조직 강제 적용 중");
  else if (!personalGuard.allowed) {
    personalHint = required && personalNext === false
      ? txt(ko, "Required module — cannot turn off", "필수 모듈 — 끌 수 없음")
      : blockShort(block, ko);
  } else if (required && state.personal === false) {
    personalHint = txt(ko, "Required module is off at personal level; turn on or reset", "필수 모듈이 개인 설정에서 꺼져 있음 — 켜거나 초기화");
  }
  let resetHint: string | null = null;
  if (!state) resetHint = unavailable;
  else if (lockedReason !== null) resetHint = lockedReason;
  else if (!state.enabled) resetHint = txt(ko, "Unavailable: module is disabled for the organization", "사용 불가: 조직에서 모듈 사용 안 함");
  else if (state.enforced) resetHint = txt(ko, "Unavailable: organization enforced", "사용 불가: 조직 강제 적용 중");
  else if (state.personal === null) resetHint = txt(ko, "No personal override to reset", "초기화할 개인 재정의 없음");
  else if (!resetGuard.allowed) resetHint = resetGuard.message;
  const status = proposal?.status ?? null;
  const tone = proposal ? "proposal" : !state ? "unknown" : state.effective ? "on" : "off";
  const effLabel = state
    ? (state.effective ? txt(ko, "Effective", "정책 유효") : txt(ko, "Not effective", "정책 비적용"))
    : txt(ko, "Unavailable", "상태 없음");
  const issueLinks = !personalOnly && row.issues.length > 0 ? (
    <span className="rc-cat-issues">
      {row.issues.map((issue) => (
        <a
          key={issue}
          className="rc-cat-issue"
          href={`${ISSUE_BASE}${issue}`}
          target="_blank"
          rel="noreferrer"
          aria-label={txt(ko, `GitHub issue #${issue}`, `GitHub 이슈 #${issue}`)}
        >
          #{issue}
        </a>
      ))}
    </span>
  ) : null;
  let reasonLine: ReactNode = null;
  if (proposal) {
    reasonLine = (
      <div className="rc-cat-reason-line" title={txt(ko, "Read-only R&D proposal; not an official module.", "읽기 전용 R&D 제안이며 공식 모듈이 아닙니다.")}>
        <span className="rc-cat-reason-text">{txt(ko, "Read-only R&D proposal — not an official module", "읽기 전용 R&D 제안 — 공식 모듈 아님")}</span>
      </div>
    );
  } else if (reason !== null) {
    const sourceLabel = block ? txt(ko, block.labelEn, block.labelKo) : txt(ko, "Server reason", "서버 사유");
    reasonLine = (
      <div className="rc-cat-reason-line" title={`${sourceLabel}: ${reason}`}>
        <span className="rc-cat-reason-source">{sourceLabel}</span>
        <span className="rc-cat-reason-text">{reason}</span>
      </div>
    );
  } else if (!state) {
    reasonLine = (
      <div className="rc-cat-reason-line">
        <span className="rc-cat-reason-text">{txt(ko, "Policy state unavailable", "정책 상태 없음")}</span>
        <button
          type="button"
          className="rc-cat-inline-btn"
          onClick={onRetry}
          disabled={controlsDisabled}
          aria-label={`${txt(ko, "Retry", "다시 시도")} ${row.id}`}
        >
          {txt(ko, "Retry", "다시 시도")}
        </button>
      </div>
    );
  } else if (!state.effective) {
    reasonLine = (
      <div className="rc-cat-reason-line">
        <span className="rc-cat-reason-text">{txt(ko, "Not effective by server policy; no reason reported", "서버 정책상 비적용, 보고된 사유 없음")}</span>
      </div>
    );
  }

  return (
    <li className={`rc-cat-row is-${tone}`}>
      <span className={`rc-cat-dot is-${tone}`} aria-hidden="true" />
      <div className="rc-cat-row-info">
        <div className="rc-cat-row-title">
          <strong className="rc-cat-name">{name}</strong>
          {proposal && status ? (
            <span className="rc-cat-eff is-proposal">{rndStatusLabel(status, ko)}</span>
          ) : state ? (
            <span className={`rc-cat-eff ${state.effective ? "is-on" : "is-off"}`} title={txt(ko, "Server-reported policy state", "서버 보고 정책 상태")}>
              {effLabel}
            </span>
          ) : (
            <span className="rc-cat-eff is-unknown">{effLabel}</span>
          )}
          {issueLinks}
        </div>
        <div className="rc-cat-row-meta">
          <code className="rc-cat-id">{row.id}</code>
          {required ? <span className="rc-cat-badge is-required">{txt(ko, "Required", "필수")}</span> : null}
          {state?.enforced ? <span className="rc-cat-badge is-enforced">{txt(ko, "Enforced", "조직 강제")}</span> : null}
        </div>
        {reasonLine}
      </div>
      {proposal ? (
        <span className="rc-cat-readonly">{txt(ko, "Read-only", "읽기 전용")}</span>
      ) : (
        <div className={`rc-cat-controls${personalOnly ? " is-personal-only" : ""}`}>
          {!personalOnly ? (
            <>
          <div className="rc-cat-control is-enable">
            <span className="rc-cat-control-label">{txt(ko, "Org enable", "조직 사용")}</span>
            <label className="rc-cat-switch">
              <input
                type="checkbox"
                role="switch"
                checked={state?.enabled ?? false}
                disabled={enableDisabled}
                onChange={() => { if (state) onToggle(row, "enabled", enableNext); }}
                aria-label={`${name} (${row.id}): ${txt(ko, "organization enable", "조직 사용")}`}
                aria-describedby={enableHint ? enableHintId : undefined}
                title={enableHint ?? undefined}
              />
              <span className="rc-cat-switch-track" aria-hidden="true"><span className="rc-cat-switch-thumb" /></span>
              <span className="rc-cat-switch-state">{formatEnabled(state?.enabled, ko)}</span>
            </label>
            {enableHint ? <span id={enableHintId} className="rc-cat-sr">{enableHint}</span> : null}
          </div>
          <div className="rc-cat-control is-enforce">
            <span className="rc-cat-control-label">{txt(ko, "Enforce", "조직 강제")}</span>
            <label className="rc-cat-switch">
              <input
                type="checkbox"
                role="switch"
                checked={state?.enforced ?? false}
                disabled={enforceDisabled}
                onChange={() => { if (state) onToggle(row, "enforced", !state.enforced); }}
                aria-label={`${name} (${row.id}): ${txt(ko, "organization enforcement", "조직 강제")}`}
                aria-describedby={enforceHint ? enforceHintId : undefined}
                title={enforceHint ?? undefined}
              />
              <span className="rc-cat-switch-track" aria-hidden="true"><span className="rc-cat-switch-thumb" /></span>
              <span className="rc-cat-switch-state">{formatEnabled(state?.enforced, ko)}</span>
            </label>
            {enforceHint ? <span id={enforceHintId} className="rc-cat-sr">{enforceHint}</span> : null}
          </div>
            </>
          ) : null}
          <div className="rc-cat-control is-personal">
            <span className="rc-cat-control-label">{txt(ko, "Personal override", "개인 재정의")}</span>
            <div className="rc-cat-personal-row">
              <label className="rc-cat-switch">
                <input
                  type="checkbox"
                  role="switch"
                  checked={state?.personal === true}
                  disabled={personalDisabled}
                  onChange={() => { if (state) onToggle(row, "personal", personalNext); }}
                  aria-label={`${name} (${row.id}): ${txt(ko, "personal override", "개인 재정의")}`}
                  aria-describedby={personalHint ? personalHintId : undefined}
                  title={personalHint ?? undefined}
                />
                <span className="rc-cat-switch-track" aria-hidden="true"><span className="rc-cat-switch-thumb" /></span>
                <span className="rc-cat-switch-state">{formatPersonal(state?.personal, ko)}</span>
              </label>
              {state && state.personal !== null ? (
                <button
                  type="button"
                  className="rc-cat-link"
                  onClick={() => onResetPersonal(row)}
                  disabled={resetPersonalDisabled}
                  aria-label={`${txt(ko, "Reset personal", "개인 설정 초기화")} ${row.id}`}
                  aria-describedby={resetHint ? resetHintId : undefined}
                  title={resetHint ?? undefined}
                >
                  {txt(ko, "Reset personal", "개인 설정 초기화")}
                </button>
              ) : null}
            </div>
            {personalHint ? <span id={personalHintId} className="rc-cat-sr">{personalHint}</span> : null}
            {state && state.personal !== null && resetHint ? <span id={resetHintId} className="rc-cat-sr">{resetHint}</span> : null}
          </div>
        </div>
      )}
    </li>
  );
}

export function ModuleCatalog({ ko, personalOnly = false }: { ko: boolean; readonly personalOnly?: boolean }) {
  const api = useConsoleApi();
  const [data, setData] = useState<CatalogData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<Failure | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [query, setQuery] = useState("");
  const [activeTab, setActiveTab] = useState<Tab>("all");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<Failure | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  const requestGenerationRef = useRef(0);
  const mutationRef = useRef(0);
  const authorizedRef = useRef(false);

  const revokePolicy = useCallback((failure: Failure, source: "load" | "action") => {
    requestGenerationRef.current += 1;
    mutationRef.current += 1;
    authorizedRef.current = false;
    setData(null);
    setConfirm(null);
    setLoading(false);
    setBusyKey(null);
    setNotice(null);
    if (source === "action") {
      setLoadError(null);
      setActionError(failure);
    } else {
      setActionError(null);
      setLoadError(failure);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const generation = ++requestGenerationRef.current;
    setLoading(true);
    setLoadError(null);
    setActionError(null);
    void (async () => {
      try {
        const raw = await api<unknown>("modules.list", {}, controller.signal);
        if (!active || controller.signal.aborted || requestGenerationRef.current !== generation) return;
        const parsed = parseCatalog(raw);
        if (!parsed) {
          setLoadError({ kind: "invalid" });
          return;
        }
        authorizedRef.current = true;
        setData(parsed);
      } catch (error) {
        if (!active || controller.signal.aborted) return;
        const failure = classifyFailure(error);
        if (failure.kind === "forbidden") {
          revokePolicy(failure, "load");
          return;
        }
        if (requestGenerationRef.current !== generation) return;
        setLoadError(failure);
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [api, reloadNonce, revokePolicy]);

  useEffect(() => {
    if (confirm) confirmRef.current?.focus();
  }, [confirm]);

  const rows = useMemo<Row[]>(() => {
    const stateById = new Map((data?.items ?? []).map((item): [string, ModuleState] => [item.id, item]));
    const issuesByModule = new Map<string, number[]>();
    for (const entry of data?.rnd ?? []) {
      const list = issuesByModule.get(entry.module);
      if (!list) issuesByModule.set(entry.module, [entry.github]);
      else if (!list.includes(entry.github)) list.push(entry.github);
    }
    const registryIds = new Set<string>();
    const list: Row[] = REGISTRY.map((manifest) => {
      registryIds.add(manifest.id);
      return {
        id: manifest.id,
        manifest,
        state: stateById.get(manifest.id) ?? null,
        issues: issuesByModule.get(manifest.id) ?? [],
        proposal: null,
      };
    });
    for (const item of data?.items ?? []) {
      if (!registryIds.has(item.id)) {
        list.push({
          id: item.id,
          manifest: null,
          state: item,
          issues: issuesByModule.get(item.id) ?? [],
          proposal: null,
        });
      }
    }
    const seenProposals = new Set<string>();
    for (const entry of data?.rnd ?? []) {
      if (entry.status === "existing-parent") continue;
      const key = `${entry.github}:${entry.module}`;
      if (seenProposals.has(key)) continue;
      seenProposals.add(key);
      list.push({ id: entry.module, manifest: null, state: null, issues: [entry.github], proposal: entry });
    }
    return list;
  }, [data]);

  const stats = useMemo(() => {
    let effective = 0;
    let enforced = 0;
    let notEffective = 0;
    let reasons = 0;
    let official = 0;
    let unknownPolicy = 0;
    let policyRows = 0;
    let proposals = 0;
    for (const row of rows) {
      if (row.proposal) {
        proposals += 1;
        continue;
      }
      policyRows += 1;
      if (row.manifest) official += 1;
      if (row.state) {
        if (row.state.effective) effective += 1;
        if (row.state.enforced) enforced += 1;
        if (!row.state.effective) notEffective += 1;
        if (reasonText(row.state) !== null) reasons += 1;
      } else {
        unknownPolicy += 1;
      }
    }
    const rndIssues = new Set((data?.rnd ?? []).map((entry) => entry.github)).size;
    return { effective, enforced, notEffective, reasons, official, unknownPolicy, policyRows, proposals, rndIssues };
  }, [rows, data]);

  const visibleRows = useMemo(() => {
    const raw = query.trim();
    const term = raw.toLocaleLowerCase();
    const issueMatch = /^#(\d+)$/.exec(raw);
    const issueNumber = issueMatch ? Number(issueMatch[1]) : null;
    return rows.filter((row) => {
      if (personalOnly) {
        if (row.proposal) return false;
      } else {
        if (activeTab === "production" || activeTab === "beta") return false;
        if (activeTab === "development" && !row.proposal) return false;
        if (activeTab === "official" && row.manifest === null) return false;
        if (activeTab === "reasons" && (row.proposal || reasonText(row.state) === null)) return false;
      }
      if (!term) return true;
      if (issueNumber !== null) return row.issues.includes(issueNumber);
      const reason = reasonText(row.state) ?? "";
      const source = classifyReason(reason || null);
      const haystack = [
        row.id,
        proposalName(row.id, false),
        proposalName(row.id, true),
        moduleName(row.id, row.manifest, false),
        moduleName(row.id, row.manifest, true),
        reason,
        source?.labelEn ?? "",
        source?.labelKo ?? "",
        ...row.issues.map((issue) => `#${issue}`),
      ].join(" ").toLocaleLowerCase();
      return haystack.includes(term);
    });
  }, [rows, activeTab, query, personalOnly]);

  const groups = useMemo(() => {
    const map = new Map<string, Row[]>();
    for (const row of visibleRows) {
      if (row.proposal) continue;
      const rawKind = row.manifest?.kind ?? "Unknown";
      const kind = (KIND_ORDER as readonly string[]).includes(rawKind) ? rawKind : "Unknown";
      const list = map.get(kind);
      if (list) list.push(row);
      else map.set(kind, [row]);
    }
    return KIND_ORDER.filter((kind) => map.has(kind)).map((kind) => ({ kind, rows: map.get(kind) ?? [] }));
  }, [visibleRows]);

  const visibleProposals = useMemo(
    () => visibleRows.filter((row) => row.proposal !== null),
    [visibleRows],
  );

  const refresh = () => {
    if (busyKey !== null || loading) return;
    setNotice(null);
    if (data) setActionError(null);
    setConfirm(null);
    setReloadNonce((value) => value + 1);
  };

  const openPolicyReset = () => {
    if (personalOnly || !data || busyKey !== null || loading) return;
    setActionError(null);
    setNotice(null);
    setConfirm({
      kind: "policyReset",
      id: null,
      value: null,
      name: "",
      danger: true,
      title: txt(ko, "Reset organization module policy?", "조직 모듈 정책을 초기화할까요?"),
      body: txt(
        ko,
        `This resets all organization module policy from version v${data.version} to defaults and clears all personal module values for every member in scope. Review the returned states after the reset.`,
        `조직 모듈 정책 버전 v${data.version}을(를) 전체 기본값으로 초기화하고 적용 범위 내 모든 구성원의 모든 개인 모듈 설정 값을 지웁니다. 초기화 후 반환된 상태를 확인하세요.`,
      ),
      confirmLabel: txt(ko, "Reset policy", "정책 초기화"),
    });
  };

  const handleToggle = (row: Row, kind: ChangeKind, value: boolean) => {
    if (personalOnly && kind !== "personal") {
      setActionError(null);
      setNotice({
        kind: "info",
        text: txt(ko, "Only personal module settings can be changed here.", "여기서는 개인 모듈 설정만 변경할 수 있습니다."),
      });
      return;
    }
    const guard = guardChange(row, kind, value, ko);
    if (!guard.allowed) {
      setNotice({ kind: "info", text: guard.message });
      return;
    }
    setActionError(null);
    setNotice(null);
    setConfirm(buildConfirm(row, kind, value, ko));
  };

  const handleResetPersonal = (row: Row) => {
    if (!row.state || busyKey !== null) return;
    const guard = guardChange(row, "personal", null, ko);
    if (!guard.allowed) {
      setActionError(null);
      setNotice({ kind: "info", text: guard.message });
      return;
    }
    setActionError(null);
    setNotice(null);
    const name = moduleName(row.id, row.manifest, ko);
    const label = `${name} (${row.id})`;
    setConfirm({
      kind: "personalReset",
      id: row.id,
      value: null,
      name,
      danger: false,
      title: txt(ko, `Reset personal override for ${label}?`, `"${label}" 모듈의 개인 재정의를 초기화할까요?`),
      body: txt(ko, "Your personal override will be cleared and you will follow organization policy and enforcement.", "개인 재정의를 지우고 조직 정책과 강제 설정을 따르게 됩니다."),
      confirmLabel: txt(ko, "Reset personal", "개인 설정 초기화"),
    });
  };

  const runMutation = async (request: ConfirmRequest) => {
    if (!data || !authorizedRef.current) return;
    if (personalOnly && request.kind !== "personal" && request.kind !== "personalReset") {
      setConfirm(null);
      setActionError(null);
      setNotice({
        kind: "info",
        text: txt(ko, "Only personal module settings can be changed here.", "여기서는 개인 모듈 설정만 변경할 수 있습니다."),
      });
      return;
    }
    setActionError(null);
    setNotice(null);
    if (request.kind !== "policyReset") {
      const row = request.id ? rows.find((item) => item.id === request.id) ?? null : null;
      if (!row) {
        setConfirm(null);
        setActionError({ kind: "invalid" });
        return;
      }
      const kind: ChangeKind = request.kind === "personalReset" ? "personal" : request.kind;
      const value = request.kind === "personalReset" ? null : request.value;
      const guard = guardChange(row, kind, value, ko);
      if (!guard.allowed) {
        setConfirm(null);
        setNotice({ kind: "info", text: guard.message });
        return;
      }
    }
    const key = request.kind === "policyReset" ? "policyReset" : `${request.id ?? ""}:${request.kind}`;
    const generation = ++requestGenerationRef.current;
    const mutationId = ++mutationRef.current;
    setBusyKey(key);
    try {
      let raw: unknown;
      if (request.kind === "policyReset") {
        raw = await api<unknown>("modules.reset", { version: data.version });
      } else if (request.id) {
        const kind: ChangeKind = request.kind === "personalReset" ? "personal" : request.kind;
        raw = await api<unknown>("modules.change", { version: data.version, id: request.id, kind, value: request.value });
      } else {
        setConfirm(null);
        return;
      }
      if (requestGenerationRef.current !== generation) return;
      const next = parseCatalog(raw);
      if (!next) {
        setConfirm(null);
        setActionError({ kind: "invalid" });
        return;
      }
      authorizedRef.current = true;
      setData(next);
      setConfirm(null);
      const saved = request.kind === "policyReset"
        ? txt(ko, "Organization module policy was reset.", "조직 모듈 정책을 초기화했습니다.")
        : request.kind === "personalReset"
          ? txt(ko, `Personal override was reset for ${request.name}.`, `${request.name}의 개인 재정의를 초기화했습니다.`)
          : txt(ko, `Saved policy change for ${request.name}.`, `${request.name}의 정책 변경을 저장했습니다.`);
      setNotice({ kind: "success", text: saved });
    } catch (error) {
      const failure = classifyFailure(error);
      if (failure.kind === "forbidden") {
        revokePolicy(failure, "action");
        return;
      }
      if (requestGenerationRef.current !== generation) return;
      const { status, code } = readConsoleError(error);
      setConfirm(null);
      if (status === 409) {
        if (isStaleRevisionCode(code)) {
          setNotice({
            kind: "conflict",
            text: txt(ko, "Module policy changed elsewhere. Reloading the latest version — review it, then try again.", "다른 곳에서 모듈 정책이 변경되었습니다. 최신 버전을 다시 불러오니 확인 후 다시 시도하세요."),
          });
          setReloadNonce((value) => value + 1);
        } else {
          setActionError({ kind: "policy", status, code: code ?? undefined });
        }
      } else {
        setActionError(failure);
      }
    } finally {
      if (mutationRef.current === mutationId) setBusyKey(null);
    }
  };

  const noLifecycleHint = txt(
    ko,
    "No verified production/beta lifecycle is published; R&D entries are not extrapolated.",
    "검증된 프로덕션·베타 수명주기가 없어 R&D 항목으로 추정하지 않습니다.",
  );
  const tabs: readonly { id: Tab; label: string; count: number | null; hint: string | null; disabled: boolean }[] = [
    { id: "all", label: txt(ko, "All", "전체"), count: rows.length, hint: null, disabled: false },
    { id: "production", label: txt(ko, "Production", "프로덕션"), count: null, hint: noLifecycleHint, disabled: true },
    { id: "beta", label: txt(ko, "Beta", "베타"), count: null, hint: noLifecycleHint, disabled: true },
    { id: "development", label: txt(ko, "Development", "개발"), count: stats.proposals, hint: null, disabled: false },
    { id: "official", label: txt(ko, "Official", "공식"), count: stats.official, hint: null, disabled: false },
    { id: "reasons", label: txt(ko, "Reasons", "사유"), count: stats.reasons, hint: null, disabled: false },
  ];

  const clearFilters = () => {
    setQuery("");
    setActiveTab("all");
  };

  const activeTabDef = tabs.find((tab) => tab.id === activeTab);
  const emptyText = personalOnly
    ? txt(ko, "No modules match your search.", "검색에 맞는 모듈이 없습니다.")
    : activeTab === "development"
      ? txt(ko, "No R&D proposals in the current server response.", "현재 서버 응답에 R&D 제안이 없습니다.")
      : activeTab === "reasons"
        ? txt(ko, "No modules report a reason.", "사유를 보고한 모듈이 없습니다.")
        : activeTabDef?.hint ?? txt(ko, "No modules match your search or filter.", "검색 또는 필터에 맞는 모듈이 없습니다.");

  const controlsDisabled = loading || busyKey !== null;
  const blockingError: Failure | null = loadError ?? actionError;
  const blockingErrorArea: "load" | "action" = loadError ? "load" : "action";
  const titleId = personalOnly ? "rc-cat-title-personal" : "rc-cat-title";

  return (
    <section className={`rc-cat${personalOnly ? " is-personal" : ""}`} aria-labelledby={titleId}>
      <header className="rc-cat-head">
        <div className="rc-cat-title-row">
          {personalOnly ? (
            <h2 id={titleId} className="rc-cat-title rc-cat-title--personal">
              {txt(ko, "Personal settings", "개인 설정")}
            </h2>
          ) : (
            <>
              <h1 id={titleId} className="rc-cat-title">{txt(ko, "Rete modules", "Rete 모듈 관리")}</h1>
              <span className="rc-cat-sr">{data ? txt(ko, `${stats.effective} of ${stats.policyRows} modules effective by server policy`, `서버 정책상 전체 ${stats.policyRows}개 중 ${stats.effective}개 모듈 유효`) : txt(ko, `Module policy state is loading; ${rows.length} modules`, `모듈 정책 상태를 불러오는 중입니다. ${rows.length}개 모듈이 있습니다.`)}</span>
              <span
                className="rc-cat-count"
                title={data ? txt(ko, "Effective modules / total modules (server policy)", "정책상 유효 모듈 / 전체 모듈 (서버 정책)") : txt(ko, "Module policy state is loading", "모듈 정책 상태를 불러오는 중")}
                aria-hidden="true"
              >
                {data ? `${stats.effective}/${stats.policyRows}` : `—/${rows.length}`}
                <span className="rc-cat-count-unit">{txt(ko, "enabled", "사용")}</span>
              </span>
            </>
          )}
        </div>
        <div className="rc-cat-head-actions">
          {loading && data ? <span className="rc-cat-refreshing" role="status">{txt(ko, "Refreshing…", "새로고침 중…")}</span> : null}
          {!personalOnly ? (
            <button type="button" className="rc-cat-btn" onClick={openPolicyReset} disabled={!data || loading || busyKey !== null}>
              {txt(ko, "Reset policy", "정책 초기화")}
            </button>
          ) : null}
          <button type="button" className="rc-cat-btn" onClick={refresh} disabled={loading || busyKey !== null}>
            <IconRefresh size={14} />{txt(ko, "Refresh", "새로고침")}
          </button>
        </div>
      </header>
      {loading && !data ? (
        <div className="rc-cat-state" role="status">
          <span className="rc-cat-spinner" aria-hidden="true" />
          <p>{txt(ko, "Loading module policy…", "모듈 정책을 불러오는 중…")}</p>
        </div>
      ) : blockingError && !data ? (
        <div className="rc-cat-state is-error" role="alert">
          {blockingError.kind === "forbidden" ? <IconShield size={24} /> : <IconWarn size={24} />}
          <p>{failureMessage(blockingError, ko, blockingErrorArea)}</p>
          <button type="button" className="rc-cat-btn is-primary" onClick={refresh} disabled={loading}>
            <IconRefresh size={14} />{txt(ko, "Retry", "다시 시도")}
          </button>
        </div>
      ) : data ? (
        <>
          {!personalOnly ? (
            <dl className="rc-cat-summary">
              <div className="rc-cat-summary-item">
                <dt>{txt(ko, "Effective permissions", "유효 권한")}</dt>
                <dd title={txt(ko, "Server-reported effective policy state", "서버가 보고한 정책상 유효 상태")}>{stats.effective} / {stats.policyRows}</dd>
              </div>
              <div className="rc-cat-summary-item">
                <dt>{txt(ko, "Enforced", "조직 강제")}</dt>
                <dd>{stats.enforced}</dd>
              </div>
              <div className="rc-cat-summary-item">
                <dt>{txt(ko, "R&D issues", "R&D 이슈")}</dt>
                <dd title={txt(ko, `${stats.proposals} non-parent R&D proposals`, `상위 모듈 없는 R&D 제안 ${stats.proposals}개`)}>{stats.rndIssues}</dd>
              </div>
              <div className="rc-cat-summary-item">
                <dt>{txt(ko, "Blocked", "차단")}</dt>
                <dd>{stats.notEffective}</dd>
              </div>
            </dl>
          ) : null}
          {notice ? (
            <div className={`rc-cat-banner is-${notice.kind}`} role={notice.kind === "conflict" ? "alert" : "status"}>
              {notice.kind === "conflict" ? <IconWarn size={16} /> : <IconInfo size={16} />}
              <span>{notice.text}</span>
              {notice.kind === "conflict" ? (
                <button type="button" className="rc-cat-banner-btn" onClick={refresh} disabled={loading || busyKey !== null}>
                  {txt(ko, "Retry", "다시 시도")}
                </button>
              ) : null}
            </div>
          ) : null}
          {actionError ? (
            <div className="rc-cat-banner is-error" role="alert">
              <IconWarn size={16} />
              <span>{failureMessage(actionError, ko, "action")}</span>
              <button type="button" className="rc-cat-banner-btn" onClick={refresh} disabled={loading || busyKey !== null}>
                {txt(ko, "Reload", "다시 불러오기")}
              </button>
            </div>
          ) : null}
          {loadError ? (
            <div className="rc-cat-banner is-error" role="alert">
              <IconWarn size={16} />
              <span>{failureMessage(loadError, ko, "load")}</span>
              <button type="button" className="rc-cat-banner-btn" onClick={refresh} disabled={loading || busyKey !== null}>
                {txt(ko, "Retry", "다시 시도")}
              </button>
            </div>
          ) : null}
          <div className={`rc-cat-toolbar${personalOnly ? " is-personal" : ""}`}>
            {!personalOnly ? (
              <div className="rc-cat-tabs" role="tablist" aria-label={txt(ko, "Module filters", "모듈 필터")}>
                {tabs.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={activeTab === tab.id}
                    className={`rc-cat-tab${activeTab === tab.id ? " is-active" : ""}`}
                    onClick={() => { if (!tab.disabled) setActiveTab(tab.id); }}
                    disabled={tab.disabled}
                    title={tab.hint ?? undefined}
                    aria-label={tab.disabled
                      ? `${tab.label}: ${tab.hint ?? txt(ko, "Unavailable", "사용 불가")}`
                      : `${tab.label}: ${tab.count === null ? txt(ko, "count unavailable", "개수 사용 불가") : tab.count}`}
                  >
                    <span>{tab.label}</span>
                    <span className="rc-cat-tab-count">{tab.count === null ? "—" : tab.count}</span>
                  </button>
                ))}
              </div>
            ) : null}
            <label className="rc-cat-search">
              <span className="rc-cat-search-icon" aria-hidden="true"><IconSearch size={15} /></span>
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={txt(ko, "Search #issue or module id", "#이슈 또는 모듈 ID 검색")}
                aria-label={txt(ko, "Search by exact #issue or module id", "정확한 #이슈 또는 모듈 ID 검색")}
              />
            </label>
          </div>
          {groups.length === 0 && visibleProposals.length === 0 ? (
            <div className="rc-cat-empty" role="status">
              <IconInfo size={20} />
              <p>{emptyText}</p>
              {query.trim().length > 0 || (!personalOnly && activeTab !== "all") ? (
                <button type="button" className="rc-cat-btn" onClick={clearFilters}>
                  {txt(ko, "Clear search and filters", "검색·필터 지우기")}
                </button>
              ) : null}
            </div>
          ) : (
            <div className="rc-cat-groups">
              {groups.map((group) => (
                <section key={group.kind} className="rc-cat-group" aria-labelledby={`rc-cat-group-${group.kind}`}>
                  <div className="rc-cat-group-head">
                    <h2 id={`rc-cat-group-${group.kind}`} className="rc-cat-group-title">{kindLabel(group.kind, ko)}</h2>
                    <span className="rc-cat-group-count">{group.rows.length}</span>
                  </div>
                  <ul className="rc-cat-rows">
                    {group.rows.map((row) => (
                      <ModuleRow
                        key={row.id}
                        row={row}
                        ko={ko}
                        personalOnly={personalOnly}
                        controlsDisabled={controlsDisabled}
                        onToggle={handleToggle}
                        onResetPersonal={handleResetPersonal}
                        onRetry={refresh}
                      />
                    ))}
                  </ul>
                </section>
              ))}
              {!personalOnly && visibleProposals.length > 0 ? (
                <section className="rc-cat-group" aria-labelledby="rc-cat-group-proposals">
                  <div className="rc-cat-group-head">
                    <h2 id="rc-cat-group-proposals" className="rc-cat-group-title">{txt(ko, "R&D proposals", "R&D 제안")}</h2>
                    <span className="rc-cat-group-count">{visibleProposals.length}</span>
                  </div>
                  <ul className="rc-cat-rows">
                    {visibleProposals.map((row) => (
                      <ModuleRow
                        key={`rnd-${row.proposal?.github ?? 0}-${row.id}`}
                        row={row}
                        ko={ko}
                        personalOnly={personalOnly}
                        controlsDisabled={controlsDisabled}
                        onToggle={handleToggle}
                        onResetPersonal={handleResetPersonal}
                        onRetry={refresh}
                      />
                    ))}
                  </ul>
                </section>
              ) : null}
            </div>
          )}
        </>
      ) : null}
      {confirm ? (
        <div
          className="rc-cat-backdrop"
          role="presentation"
          onMouseDown={(event) => { if (event.target === event.currentTarget && busyKey === null) setConfirm(null); }}
          onKeyDown={(event) => { if (event.key === "Escape" && busyKey === null) setConfirm(null); }}
        >
          <div className="rc-cat-dialog" role="dialog" aria-modal="true" aria-labelledby="rc-cat-confirm-title" aria-describedby="rc-cat-confirm-body">
            <div className="rc-cat-dialog-head">
              <IconShield size={18} />
              <h2 id="rc-cat-confirm-title">{confirm.title}</h2>
            </div>
            <p id="rc-cat-confirm-body">{confirm.body}</p>
            <div className="rc-cat-dialog-actions">
              <button type="button" className="rc-cat-btn" onClick={() => setConfirm(null)} disabled={busyKey !== null}>
                {txt(ko, "Cancel", "취소")}
              </button>
              <button
                ref={confirmRef}
                type="button"
                className={`rc-cat-btn ${confirm.danger ? "is-danger" : "is-primary"}`}
                onClick={() => { void runMutation(confirm); }}
                disabled={busyKey !== null}
              >
                {busyKey !== null ? txt(ko, "Saving…", "저장 중…") : confirm.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
