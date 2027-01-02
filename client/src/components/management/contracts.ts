import type { EnrollmentHoldInventory } from "./enrollmentHoldTypes.ts";
import type { RelayNoticeInventory } from "./relayNoticeTypes.ts";
import type { LinuxPreflight } from "./linuxCapturePath.ts";
import type { TrustRolloutInventory } from "./trustRolloutTypes.ts";
import type { DetailFreshness } from "../../../management/policyFreshness.ts";
export type * from "./relayNoticeTypes.ts";
export type ReportedFeatureStatus =
  | "available"
  | "not-included"
  | "policy-blocked"
  | "permission-required"
  | "not-applicable";
export type FeatureId = "terminal" | "clipboard.text-image" | "core.host";
export type FeatureStatus = ReportedFeatureStatus | "unknown";
export const CONTRACT_VERSION = 1;
export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 100;
const POLICY_COMPARISONS = [
  "terminal:same", "terminal:different", "terminal:unverified",
  "clipboard.text-image:same", "clipboard.text-image:different", "clipboard.text-image:unverified",
] as const;
export const POLICY_REPORTS = [
  "terminal:allow", "terminal:approval_required", "terminal:deny", "terminal:unknown",
  "terminal:lower", "terminal:changed", "terminal:incomparable",
  "clipboard.text-image:allow", "clipboard.text-image:approval_required",
  "clipboard.text-image:deny", "clipboard.text-image:unknown",
  "clipboard.text-image:lower", "clipboard.text-image:changed", "clipboard.text-image:incomparable",
  ...POLICY_COMPARISONS,
] as const;
export type PolicyReport = (typeof POLICY_REPORTS)[number];

export function isPolicyComparison(value: PolicyReport | null | undefined): value is (typeof POLICY_COMPARISONS)[number] {
  return POLICY_COMPARISONS.some(report => report === value);
}

export const DESKTOP_CHANGES = ["version", "profile", "terminal", "microphone", "incomparable"] as const;
export type DesktopChange = (typeof DESKTOP_CHANGES)[number];
export const PREFLIGHT_CHANGES = ["space", "windows", "macos", "linux", "restart", "incomparable"] as const;
export type PreflightChange = (typeof PREFLIGHT_CHANGES)[number];
export const CERTIFICATE_STATES = ["expired", "soon", "later", "unknown", "missing"] as const;
export type CertificateState = (typeof CERTIFICATE_STATES)[number];

export const REPORT_STATES = [
  "normal", "delayed", "long-unreported", "never-reported", "pending",
] as const;
export type ReportState = (typeof REPORT_STATES)[number];
export const VERSION_STATES = ["below", "met", "unknown", "unconfigured"] as const;
export type VersionState = (typeof VERSION_STATES)[number];
export const ATTENTION_REASONS = [
  "version-below", "update-failed", "policy-mismatch", "permission-required", "disk-low",
] as const;
export type AttentionReason = (typeof ATTENTION_REASONS)[number];
export const ATTENTION_MODES = ["summary", "only"] as const;
export type AttentionMode = (typeof ATTENTION_MODES)[number];
export const ATTENTION_REASON_LABELS: Readonly<Record<AttentionReason, { readonly ko: string; readonly en: string }>> = {
  "version-below": { ko: "버전 미달", en: "Version below target" },
  "update-failed": { ko: "업데이트 실패", en: "Update failed" },
  "policy-mismatch": { ko: "정책 불일치", en: "Policy mismatch" },
  "permission-required": { ko: "권한 필요", en: "Permission required" },
  "disk-low": { ko: "디스크 부족", en: "Disk low" },
};
export const VERSION_STATE_LABELS: Readonly<Record<VersionState, string>> = {
  below: "목표 미달",
  met: "목표 충족",
  unknown: "보고 없음",
  unconfigured: "목표 미지정",
};

export type Os = "windows" | "macos" | "linux";
export type DeviceOs = Os | "unknown";
export const OS_LABELS: Readonly<Record<DeviceOs, string>> = {
  windows: "Windows",
  macos: "macOS",
  linux: "Linux",
  unknown: "미보고",
};
export type DeviceId = string;
export type ScopeRevision = string;

export const REPORT_STATE_LABELS: Readonly<Record<ReportState, string>> = {
  normal: "보고 정상",
  delayed: "보고 지연",
  "long-unreported": "장기 미보고",
  "never-reported": "최초 미보고",
  pending: "판정 보류",
};

export type ReportClock =
  | { readonly kind: "collecting"; readonly asOf: string }
  | { readonly kind: "outage"; readonly lastConfirmedState: ReportState | null };

/** Timestamps are UTC server receipt/snapshot times in ISO 8601. */
export function classifyReport(lastReportAt: string | null, clock: ReportClock): ReportState {
  if (clock.kind === "outage") return clock.lastConfirmedState ?? "pending";
  if (lastReportAt === null) return "never-reported";

  const ageMs = Date.parse(clock.asOf) - Date.parse(lastReportAt);
  if (!Number.isFinite(ageMs) || ageMs < 0) {
    throw new RangeError("보고 수신 시각 또는 기준 시각이 올바르지 않습니다.");
  }
  if (ageMs <= 180_000) return "normal";
  if (ageMs <= 900_000) return "delayed";
  return "long-unreported";
}

export interface Option<Value extends string = string> {
  readonly id: Value;
  readonly label: string;
}

export interface GroupOption extends Option {
  readonly siteId: string;
}

export interface ScopeOptions {
  readonly sites: readonly Option[];
  readonly groups: readonly GroupOption[];
  readonly os: readonly Option<DeviceOs>[];
}

export interface ManagementSession {
  readonly deviceAuditExportSupported?: true;
  readonly softwarePreviewSupported?: true;
  readonly assetBatchSupported?: true;
  readonly assetBatchFirstReceiptSupported?: true;
  readonly queueEscalationSupported?: true;
  readonly teamBookSupported?: true;
  readonly batchWatchSupported?: true;
  readonly bulkPreflightSupported?: true;
  readonly reportWatchAuditSupported?: true;
  readonly enrollmentReviewSupported?: true;
  readonly onboardingReviewSupported?: true;
  readonly enrollmentProofSupported?: true;
  readonly enrollmentCodeSupported?: true;
  readonly enrollmentCodeSummarySupported?: true;
  readonly enrollmentAuditSupported?: true;
  readonly enrollmentExceptionSupported?: true;
  readonly enrollmentExceptionHistorySupported?: true;
  readonly fieldRecoverySupported?: true;
  readonly fieldRecoveryQueueSupported?: true;
  readonly onboardingExceptionSupported?: true;
  readonly onboardingReasonSupported?: true;
  readonly onboardingOwnershipSupported?: true;
  readonly organization: Option;
  readonly principal: Option & { readonly role: string };
  readonly permissions: { readonly clients: boolean; readonly organization: boolean };
  readonly scopeRevision: ScopeRevision;
  readonly scope: ScopeOptions;
  readonly syncedAt: string;
}
export interface DeviceRow {
  readonly id: DeviceId;
  /** Active installation generation; present on list rows only for attention queries. */
  readonly generation?: number;
  readonly name: string;
  readonly alias: string | null;
  readonly editVersion?: string;
  readonly site: Option;
  readonly group: GroupOption | null;
  readonly owner: string | null;
  readonly tags?: readonly string[];
  readonly os: DeviceOs;
  readonly version: string;
  readonly lastReportAt: string | null;
  readonly reportState: ReportState;
  readonly versionSource?: VersionSource;
  readonly reportSuspended?: true;
  readonly versionTarget?: { readonly target: string | null; readonly state: VersionState };
  readonly featureReport?: { readonly id: FeatureId; readonly status: FeatureStatus };
  readonly policyReport?: PolicyReport;
  readonly desktopChange?: DesktopChange;
  readonly preflightChange?: PreflightChange;
  readonly certificateState?: CertificateState;
  readonly attentionReasons?: readonly AttentionReason[];
}

export type Observation<Value> =
  | { readonly kind: "observed"; readonly value: Value; readonly observedAt: string }
  | {
      readonly kind: "missing";
      readonly reason: "not-collected" | "unsupported" | "forbidden";
      readonly observedAt: string | null;
    };

export interface RecentReport {
  readonly sequence: number;
  readonly receivedAt: string;
  readonly os: Os;
  readonly version: string;
}

export interface PreflightHistoryEntry {
  readonly sequence: number;
  readonly preflight: PlatformPreflight | null;
}

export interface FrontendBuild {
  readonly profile: "full" | "controller" | "agent";
  readonly terminal: boolean;
  readonly clipboard: boolean;
  readonly receivedAt: string;
}

export interface DesktopBuild {
  readonly schemaVersion: 1;
  readonly version: string;
  readonly os: Os;
  readonly profile: "full" | "controller" | "agent";
  readonly terminalExcluded: boolean;
  readonly microphoneExcluded: boolean;
  readonly receivedAt: string;
}

export interface DesktopHistoryEntry {
  readonly sequence: number;
  readonly build: Omit<DesktopBuild, "receivedAt"> | null;
}

export interface EnrollmentEvent {
  readonly kind: "registered" | "moved" | "replaced" | "retired" | "reactivated" | "baseline";
  readonly generation: number;
  readonly siteId: string;
  readonly recordedAt: string;
}

export interface EnrollmentHistory {
  readonly generation: number;
  readonly events: readonly EnrollmentEvent[];
}

export interface RetiredQuery {
  readonly q: string;
  readonly site: string | null;
  readonly cursor: string | null;
  readonly retiredFrom?: string;
  readonly retiredTo?: string;
  readonly generation?: number;
  readonly recovery?: true;
  readonly recoveryState?: RetiredRecoveryState;
  readonly recoverySites?: true;
}

export type RetiredRecoveryState = "pending" | "confirmed" | "unknown";

export interface RetiredRecoverySite {
  readonly siteId: string;
  readonly pending: number;
  readonly confirmed: number;
  readonly unknown: number;
}

export interface RetiredInstallation {
  readonly id: DeviceId;
  readonly generation: number;
  readonly siteId: string;
  readonly retiredAt: string;
  readonly events: readonly EnrollmentEvent[];
  readonly recoveryAtRetirement?: RetiredRecoveryState;
}

export interface RetiredPage {
  readonly scopeRevision: ScopeRevision;
  readonly total: number;
  readonly items: readonly RetiredInstallation[];
  readonly nextCursor: string | null;
  readonly generation?: number;
  readonly recovery?: true;
  readonly recoveryState?: RetiredRecoveryState;
  readonly recoverySites?: readonly RetiredRecoverySite[];
}

export type EnrollmentAuditAction = "approve" | "revoke" | "invalidate";

export interface EnrollmentAuditQuery {
  readonly device: string;
  readonly site: string | null;
  readonly action: EnrollmentAuditAction | null;
  readonly cursor: string | null;
}

export interface EnrollmentAuditItem {
  readonly eventId: string;
  readonly id: DeviceId;
  readonly siteId: string;
  readonly action: EnrollmentAuditAction;
  readonly actor: string | null;
  readonly recordedAt: string;
  readonly fingerprintSuffix: string;
}

export interface EnrollmentAuditPage {
  readonly scopeRevision: ScopeRevision;
  readonly total: number;
  readonly items: readonly EnrollmentAuditItem[];
  readonly nextCursor: string | null;
}

export type OnboardingStage = "planned" | "awaiting" | "suspended";

export interface EnrollmentExceptionCommand {
  readonly revision: string;
  readonly reason: "identity" | "approval" | "network" | "installation" | "other" | null;
  readonly retry: "blocked" | "ready" | "scheduled" | null;
}

export interface EnrollmentException extends EnrollmentExceptionCommand {
  readonly scopeRevision: ScopeRevision;
  readonly id: DeviceId;
  readonly siteId: string;
  readonly ownerId: string | null;
  readonly changedAt: string | null;
}

export interface EnrollmentExceptionEvent {
  readonly action: "save" | "takeover" | "clear" | "invalidate";
  readonly recordedAt: string;
  readonly reason: NonNullable<EnrollmentExceptionCommand["reason"]>;
  readonly retry: NonNullable<EnrollmentExceptionCommand["retry"]>;
  readonly actorId: string | null;
  readonly previousOwnerId: string | null;
}

export interface EnrollmentExceptionHistory {
  readonly scopeRevision: ScopeRevision;
  readonly id: DeviceId;
  readonly siteId: string;
  readonly revision: string;
  readonly hasMore: boolean;
  readonly events: readonly EnrollmentExceptionEvent[];
}
export type OnboardingCollection = "all" | "outage" | "unflagged";
export type OnboardingAge = "all" | "day" | "unknown";
export type OnboardingReview = "all" | "missing" | "pending" | "approved" | "revoked";
export type OnboardingException = "all" | "none" | "blocked" | "ready" | "scheduled" | "mine";
export type OnboardingExceptionCounts = Readonly<Record<Exclude<OnboardingException, "all">, number>>;
export type OnboardingCounts = Readonly<Record<
  OnboardingStage, Readonly<Record<Exclude<OnboardingCollection, "all">, number>>
>>;

export interface OnboardingQuery {
  readonly q: string;
  readonly site: string | null;
  readonly stage: OnboardingStage | null;
  readonly cursor: string | null;
  readonly collection?: OnboardingCollection;
  readonly age?: OnboardingAge;
  readonly review?: OnboardingReview;
  readonly exception?: OnboardingException;
  readonly reason?: NonNullable<EnrollmentExceptionCommand["reason"]>;
  readonly ownership?: "mine" | "others";
}

export interface OnboardingItem {
  readonly id: DeviceId;
  readonly name: string;
  readonly siteId: string;
  readonly generation: number | null;
  readonly stage: OnboardingStage;
  readonly collectionOutage: boolean;
  readonly reviewState?: Exclude<OnboardingReview, "all">;
  readonly exception?: null | {
    readonly reason: NonNullable<EnrollmentExceptionCommand["reason"]>;
    readonly retry: NonNullable<EnrollmentExceptionCommand["retry"]>;
    readonly ownerId: string;
    readonly mine: boolean;
  };
  readonly since?: null | {
    readonly kind: "registered" | "moved" | "replaced" | "reactivated";
    readonly recordedAt: string;
  };
}

export interface OnboardingPage {
  readonly scopeRevision: ScopeRevision;
  readonly total: number;
  readonly items: readonly OnboardingItem[];
  readonly nextCursor: string | null;
  readonly counts?: OnboardingCounts;
  readonly exceptionCounts?: OnboardingExceptionCounts;
  readonly reason?: NonNullable<EnrollmentExceptionCommand["reason"]>;
  readonly ownership?: "mine" | "others";
  readonly asOf?: string;
}

export type PlatformPreflight = {
  readonly arch: "x64" | "arm64" | "other";
  readonly requiredMiB: number;
  readonly space: "enough" | "insufficient" | "unknown";
  readonly receivedAt: string;
} & (
  | {
    readonly install: "system" | "user" | "unknown";
    readonly service: "running" | "stopped" | "missing" | "not-applicable" | "unknown";
    readonly tray: "running" | "stopped" | "unknown";
    readonly session: "active" | "signed-out" | "unknown";
  }
  | {
    readonly screen: "granted" | "denied" | "restart-required" | "unknown";
    readonly input: "granted" | "denied" | "restart-required" | "unknown";
  }
  | LinuxPreflight
);

export type ReportControlAction = "suspend" | "resume";

export interface ReportControl {
  readonly id: DeviceId;
  readonly generation: number;
  readonly suspended: boolean;
  readonly revision: string;
  readonly events: readonly {
    readonly action: ReportControlAction;
    readonly actor: string;
    readonly recordedAt: string;
  }[];
}

export interface FieldQueueQuery {
  readonly q: string;
  readonly site: string | null;
  readonly state: "all" | "none" | "pending" | "confirmed";
  readonly cursor: string | null;
}

type FieldQueueState = Exclude<FieldQueueQuery["state"], "all">;

export interface FieldQueuePage {
  readonly scopeRevision: ScopeRevision;
  readonly total: number;
  readonly counts: Readonly<Record<FieldQueueState, number>>;
  readonly items: readonly {
    readonly id: DeviceId;
    readonly name: string;
    readonly siteId: string;
    readonly generation: number;
    readonly state: FieldQueueState;
    readonly changedAt: string | null;
  }[];
  readonly nextCursor: string | null;
}

export interface FieldRecoveryCommand {
  readonly controlRevision: string;
  readonly revision: string;
  readonly action: "request" | "confirm";
}

export interface FieldRecovery {
  readonly scopeRevision: ScopeRevision;
  readonly id: DeviceId;
  readonly generation: number;
  readonly controlRevision: string;
  readonly revision: string;
  readonly state: "none" | "pending" | "confirmed";
  readonly events: readonly {
    readonly action: FieldRecoveryCommand["action"];
    readonly actorId: string | null;
    readonly recordedAt: string;
  }[];
}

export interface ReportRecovery {
  readonly phase: "observing" | "confirmed";
  readonly previousAt: string;
  readonly firstAt: string;
  readonly confirmedAt: string | null;
}

export interface EnrollmentReview {
  readonly id: DeviceId;
  readonly organizationId: string;
  readonly siteId: string;
  readonly spkiSha256: string;
  readonly revision: string;
  readonly state: "pending" | "approved" | "revoked";
  readonly actor: string | null;
  readonly changedAt: string | null;
}

export interface EnrollmentReviewCommand {
  readonly action: "approve" | "revoke";
  readonly revision: string;
  readonly spkiSha256: string;
}

export interface EnrollmentProof {
  readonly id: DeviceId;
  readonly organizationId: string;
  readonly siteId: string;
  readonly revision: string;
  readonly state: "none" | "pending" | "verified";
  readonly nonce: string | null;
  readonly expiresAt: string | null;
  readonly verifiedAt: string | null;
}

export type EnrollmentProofCommand =
  | { readonly action: "challenge"; readonly revision: string }
  | { readonly action: "verify"; readonly revision: string; readonly nonce: string;
    readonly publicKey: string; readonly signature: string };

export interface EnrollmentCodeRequest {
  readonly revision: string;
  readonly verifiedAt: string;
}

export interface EnrollmentCodeStatus extends EnrollmentCodeRequest {
  readonly scopeRevision: ScopeRevision;
  readonly id: DeviceId;
  readonly organizationId: string;
  readonly siteId: string;
  readonly asOf: string;
  readonly state: "none" | "pending" | "consumed" | "elapsed" | "inactive";
  readonly issuedAt: string | null;
  readonly expiresAt: string | null;
  readonly consumedAt: string | null;
}

export interface EnrollmentCodeSummary {
  readonly scopeRevision: ScopeRevision;
  readonly organizationId: string;
  readonly asOf: string;
  readonly items: readonly {
    readonly id: DeviceId;
    readonly siteId: string;
    readonly state: EnrollmentCodeStatus["state"] | "unavailable";
  }[];
}

export interface EnrollmentCode extends EnrollmentCodeRequest {
  readonly id: DeviceId;
  readonly organizationId: string;
  readonly siteId: string;
  readonly code: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

export interface ReportWatch {
  readonly operationId: string;
  readonly state: "waiting" | "received" | "cancelled" | "expired" | "interrupted";
  readonly startedAt: string;
  readonly expiresAt: string;
  readonly finishedAt: string | null;
  readonly sequence: number | null;
  readonly canCancel: boolean;
}

export interface ReportWatchAttempt {
  readonly attempt: number;
  readonly state: "leased" | "started" | "expired" | "closed" | "checking" | "received";
  readonly sequence: number;
  readonly claimedAt: string;
  readonly startedAt: string | null;
  readonly expiresAt: string;
}

export interface ReportWatchView {
  readonly id: DeviceId;
  readonly generation: number;
  readonly revision: string;
  readonly watch: ReportWatch | null;
  readonly attempts?: readonly ReportWatchAttempt[];
  readonly asOf?: string;
}

export interface BatchWatchRequest {
  readonly operationId: string;
  readonly targets: readonly { readonly id: DeviceId; readonly editVersion: string }[];
}

export interface BatchRetryRequest {
  readonly operationId: string;
  readonly snapshotHash: string;
  readonly asOf: string;
  readonly targets: readonly {
    readonly id: DeviceId;
    readonly generation: number;
    readonly watchId: string;
    readonly state: "expired" | "interrupted" | "cancelled";
    readonly status: "delayed" | "long-unreported" | "never-reported";
    readonly lastSequence: number | null;
  }[];
}

export interface BatchWatchItem {
  readonly id: DeviceId;
  readonly generation: number;
  readonly state: ReportWatch["state"] | "suspended" | "busy";
  readonly watchId: string | null;
  readonly finishedAt: string | null;
  readonly sequence: number | null;
}

export interface BatchWatchPage {
  readonly scopeRevision: ScopeRevision;
  readonly operationId: string;
  readonly startedAt: string;
  readonly snapshotHash: string;
  readonly items: readonly BatchWatchItem[];
  readonly links?: {
    readonly parent: BatchHistoryItem | null;
    readonly children: readonly BatchHistoryItem[];
  };
  readonly asOf?: string;
  readonly followUp?: readonly (Pick<BatchDeviceDetail, "status" | "lastReportAt" | "lastSequence"> & {
    readonly id: DeviceId;
  })[];
  readonly builds?: readonly {
    readonly id: DeviceId;
    readonly build: DesktopBuild | null;
  }[];
  readonly versions?: readonly {
    readonly id: DeviceId;
    readonly baselineSequence: number | null;
    readonly baseline: RecentReport | null;
    readonly latest: RecentReport | null;
  }[];
  readonly attempts?: readonly {
    readonly id: DeviceId;
    readonly watchId: string | null;
    readonly attempts: readonly ReportWatchAttempt[];
  }[];
}

export interface BatchDeviceDetail {
  readonly scopeRevision: ScopeRevision;
  readonly operationId: string;
  readonly startedAt: string;
  readonly snapshotHash: string;
  readonly asOf: string;
  readonly item: BatchWatchItem;
  readonly status: ReportState | "suspended" | "outage";
  readonly lastReportAt: string | null;
  readonly lastSequence: number | null;
}

export interface ReportWatchAuditQuery {
  readonly operationId: string;
  readonly state: ReportWatch["state"] | null;
  readonly cursor: string | null;
}

export interface ReportWatchAuditItem {
  readonly operationId: string;
  readonly state: ReportWatch["state"];
  readonly actor: "self" | "admin" | "system";
  readonly recordedAt: string;
  readonly sequence: number | null;
}

export interface ReportWatchAuditPage {
  readonly scopeRevision: ScopeRevision;
  readonly id: DeviceId;
  readonly generation: number;
  readonly revision: string;
  readonly total: number;
  readonly items: readonly ReportWatchAuditItem[];
  readonly nextCursor: string | null;
}

export interface ReportWatchCommand {
  readonly action: "start" | "cancel";
  readonly operationId: string;
  readonly revision: string;
}

interface PolicyEvidenceEntry {
  readonly version: number;
  readonly local: "allow" | "deny";
  readonly effective: "allow" | "approval_required" | "deny";
  readonly receivedAt: string;
}

export type PolicyEvidence = {
  readonly terminal: PolicyEvidenceEntry | null;
  readonly "clipboard.text-image": PolicyEvidenceEntry | null;
};

export interface PolicyHistoryEntry {
  readonly sequence: number;
  readonly observation: Readonly<Partial<Record<PolicyModule, {
    readonly version: number;
    readonly local: "allow" | "deny";
    readonly effective: PolicyAction;
  }>>> | null;
}

export interface FeatureHistoryEntry {
  readonly sequence: number;
  readonly modules: Readonly<Partial<Record<FeatureId, ReportedFeatureStatus>>>;
}

export interface ReportCertificate {
  readonly receivedAt: string;
  readonly expiresAt: string;
  readonly asOf: string;
}

export interface FieldReturn {
  readonly requestedAt: string;
  readonly confirmedAt: string | null;
  readonly resumedAt: string;
  readonly firstReport: { readonly sequence: number; readonly receivedAt: string } | null;
}

export interface DeviceRecord extends DeviceRow {
  readonly firstReceipt?: {
    readonly generation: number;
    readonly sequence: number;
    readonly receivedAt: string;
  } | null;
  readonly fieldReturn?: FieldReturn | null;
  readonly reportCertificate?: ReportCertificate | null;
  readonly policyEvidence?: PolicyEvidence;
  readonly policyFreshness?: DetailFreshness;
  readonly policyHistory?: readonly PolicyHistoryEntry[];
  readonly reportControl?: ReportControl;
  readonly reportWatchSupported?: true;
  readonly reportRecovery?: ReportRecovery;
  /**
   * W7 supplies this installation's site outage even on direct detail loads.
   * W4 warns whenever non-null and renders the supplied frozen reportState
   * (pending if never confirmed). Null means collection is unaffected.
   */
  readonly collectionOutage: CollectionOutage | null;
  readonly profile: Observation<string>;
  readonly capabilities: readonly {
    readonly id: string;
    readonly label: string;
    readonly available: Observation<boolean>;
    readonly reportedStatus?: ReportedFeatureStatus;
  }[];
  readonly lastError: Observation<{ readonly message: string; readonly nextStep: string } | null>;
  readonly history: Observation<readonly { readonly receivedAt: string; readonly summary: string }[]>;
  /** Accepted reports for the current binding, newest sequence first. */
  readonly recentReports?: readonly RecentReport[];
  readonly featureHistory?: readonly FeatureHistoryEntry[];
  readonly frontendBuild?: FrontendBuild;
  readonly desktopBuild?: DesktopBuild;
  readonly desktopHistory?: readonly DesktopHistoryEntry[];
  readonly preflight?: PlatformPreflight;
  readonly preflightHistory?: readonly PreflightHistoryEntry[];
  readonly enrollment?: EnrollmentHistory;
}

export interface CollectionOutage {
  readonly site: Option;
  /** Last confirmed collection snapshot, not the device's last report. */
  readonly lastConfirmedAt: string | null;
}

export type SiteDiagnostic = {
  readonly site: Option;
  readonly registered: number;
  readonly affected: number;
} & (
  | {
    readonly cause: "collection-outage";
    readonly delayed: null;
    readonly longUnreported: null;
    readonly neverReported: null;
    readonly lastConfirmedAt: string | null;
  }
  | {
    readonly cause: "report-delay";
    readonly delayed: number;
    readonly longUnreported: number;
    readonly neverReported: number;
    readonly lastConfirmedAt: null;
  }
);

export function outageForSite(collection: readonly CollectionOutage[], site: Option): CollectionOutage | null {
  return collection.find(outage => outage.site.id === site.id) ?? null;
}

export type VersionSource = "desktop" | "other" | "unreported";
export const VERSION_SOURCES: readonly VersionSource[] = ["desktop", "other", "unreported"];

export type ReportMode = "accepting" | "suspended";
export type AssignmentGap = "group" | "owner" | "tags" | "any";

export interface ClientFilters {
  readonly q: string;
  readonly site: string | null;
  readonly group: string | null;
  readonly os: DeviceOs | null;
  readonly status: ReportState | null;
  readonly reportMode?: ReportMode | null;
  readonly versionSource?: VersionSource | null;
  readonly versionState?: VersionState | null;
  readonly feature?: FeatureId | null;
  readonly featureStatus?: FeatureStatus | null;
  readonly policyReport?: PolicyReport | null;
  readonly desktopChange?: DesktopChange | null;
  readonly preflightChange?: PreflightChange | null;
  readonly certificateState?: CertificateState | null;
  readonly assignmentGap?: AssignmentGap | null;
  readonly attention?: AttentionMode | null;
  readonly sort: {
    readonly by: "name" | "lastReportAt" | "version" | "os" | "group" | "status";
    readonly direction: "asc" | "desc";
  };
}

export function clientQuery(filters: ClientFilters, cursor: string | null, limit: number): ClientQuery {
  const { reportMode, versionSource, versionState, feature, featureStatus, policyReport, desktopChange, preflightChange, certificateState, assignmentGap, attention, ...rest } = filters;
  return {
    ...rest,
    ...(reportMode == null ? {} : { reportMode }),
    ...(versionSource == null ? {} : { versionSource }),
    ...(versionState == null ? {} : { versionState }),
    ...(feature == null ? {} : { feature }),
    ...(featureStatus == null ? {} : { featureStatus }),
    ...(policyReport == null ? {} : { policyReport }),
    ...(desktopChange == null ? {} : { desktopChange }),
    ...(preflightChange == null ? {} : { preflightChange }),
    ...(certificateState == null ? {} : { certificateState }),
    ...(assignmentGap == null ? {} : { assignmentGap }),
    ...(attention == null ? {} : { attention }),
    cursor,
    limit,
  };
}

export interface ClientQuery extends ClientFilters {
  readonly cursor: string | null;
  readonly limit: number;
}

export interface ClientPage {
  readonly asOf: string;
  readonly selectionCursor?: string;
  readonly scopeRevision: ScopeRevision;
  readonly policyReport?: PolicyReport;
  readonly desktopChange?: DesktopChange;
  readonly preflightChange?: PreflightChange;
  readonly certificateState?: CertificateState;
  readonly assignmentGap?: AssignmentGap;
  readonly attentionTotal?: number;
  readonly attentionUnknown?: number;
  readonly versionSource?: VersionSource;
  readonly versionSourceCounts?: Readonly<Record<VersionSource, number>>;
  readonly collection: readonly CollectionOutage[];
  /** Scoped tally before report mode, feature, version and report state filters. */
  readonly reportModeCounts?: Readonly<Record<ReportMode, number>>;
  /** Receipt and suspension tally after all filters, before pagination. */
  readonly receiptCounts?: Readonly<Record<"waiting" | "suspendedEmpty" | "received" | "suspendedReceived", number>>;
  /** Scoped diagnostics before the report state filter and pagination. */
  readonly siteDiagnostics?: readonly SiteDiagnostic[];
  /** Scoped search and site/group/OS filters apply before this tally. */
  readonly versionCounts?: Readonly<Record<VersionState, number>>;
  readonly featureFilters?: true;
  /** Scoped tally before feature status, version and report state filters. */
  readonly featureCounts?: Readonly<Record<FeatureStatus, number>>;
  /** The version filter also applies before the report state tally. */
  readonly counts: Readonly<Record<ReportState, number>>;
  /** Planned assets have no installation ID and never enter counts, total or items. */
  readonly planned: number;
  /** Registered installations after applying the status filter. */
  readonly total: number;
  readonly items: readonly DeviceRow[];
  readonly nextCursor: string | null;
}

export function matchesAssignmentPage(
  { assignmentGap }: Pick<ClientFilters, "assignmentGap">, page: ClientPage,
): boolean {
  if (assignmentGap == null) return page?.assignmentGap === undefined;
  if (assignmentGap !== "group" && assignmentGap !== "owner" &&
      assignmentGap !== "tags" && assignmentGap !== "any") return false;
  return page?.assignmentGap === assignmentGap && page.planned === 0 &&
    Array.isArray(page.items) && page.items.every(row =>
      ((assignmentGap === "group" || assignmentGap === "any") && row?.group === null) ||
      ((assignmentGap === "owner" || assignmentGap === "any") && row?.owner === null) ||
      ((assignmentGap === "tags" || assignmentGap === "any") && Array.isArray(row?.tags) && row.tags.length === 0),
    );
}

export function matchesPolicyPage({ policyReport }: Pick<ClientFilters, "policyReport">, page: ClientPage): boolean {
  const items = page?.items;
  if (policyReport == null) {
    return page?.policyReport === undefined &&
      !(Array.isArray(items) && items.some(row => row?.policyReport !== undefined));
  }
  return POLICY_REPORTS.includes(policyReport) && page?.policyReport === policyReport &&
    page.planned === 0 && Array.isArray(items) && items.every(row => row?.policyReport === policyReport) &&
    (!isPolicyComparison(policyReport) || validSelectionSnapshot(page));
}

export function matchesDesktopChangePage(
  { desktopChange }: Pick<ClientFilters, "desktopChange">, page: ClientPage,
): boolean {
  if (page == null) return false;
  const { items } = page;
  const hasEcho = Object.hasOwn(page, "desktopChange");
  if (desktopChange == null) {
    return !hasEcho &&
      !(Array.isArray(items) && items.some(row => row != null && Object.hasOwn(row, "desktopChange")));
  }
  return DESKTOP_CHANGES.includes(desktopChange) && hasEcho && page.desktopChange === desktopChange &&
    page.planned === 0 && Array.isArray(items) && items.every(row =>
      row != null && Object.hasOwn(row, "desktopChange") && row.desktopChange === desktopChange);
}

export function validSelectionSnapshot(page: ClientPage): boolean {
  const { asOf, items, selectionCursor, total } = page;
  const timestamp = typeof asOf === "string" && asOf.length === 24 ? Date.parse(asOf) : NaN;
  return Object.hasOwn(page, "selectionCursor") && typeof selectionCursor === "string" && selectionCursor.trim() !== "" &&
    Number.isFinite(timestamp) && new Date(timestamp).toISOString() === asOf &&
    page.planned === 0 && Number.isSafeInteger(total) && total >= 0 &&
    Array.isArray(items) && items.length <= total &&
    items.every(row => row != null && !Object.hasOwn(row, "selectionCursor"));
}

export function matchesPreflightChangePage(
  { preflightChange }: Pick<ClientFilters, "preflightChange">, page: ClientPage,
): boolean {
  if (page == null) return false;
  const { items } = page;
  const hasEcho = Object.hasOwn(page, "preflightChange");
  if (preflightChange == null) {
    return !hasEcho &&
      !(Array.isArray(items) && items.some(row => row != null && Object.hasOwn(row, "preflightChange")));
  }
  return PREFLIGHT_CHANGES.includes(preflightChange) && hasEcho && page.preflightChange === preflightChange &&
    validSelectionSnapshot(page) && items.every(row =>
      Object.hasOwn(row, "preflightChange") && row.preflightChange === preflightChange);
}

export function matchesCertificateStatePage(
  { certificateState, preflightChange, policyReport, attention }: Pick<ClientFilters, "certificateState" | "preflightChange" | "policyReport" | "attention">,
  page: ClientPage,
): boolean {
  if (page == null) return false;
  const { items } = page;
  const hasEcho = Object.hasOwn(page, "certificateState");
  const attentionOnly = attention === "only";
  if (certificateState == null) {
    const hasCursor = Object.hasOwn(page, "selectionCursor");
    const attentionSnapshot = attentionOnly && (Object.hasOwn(page, "attentionTotal") || hasCursor);
    return !hasEcho &&
      (preflightChange != null || isPolicyComparison(policyReport) || attentionOnly || !hasCursor) &&
      (!attentionSnapshot || validSelectionSnapshot(page)) &&
      !(Array.isArray(items) && items.some(row =>
        row != null && (Object.hasOwn(row, "certificateState") || Object.hasOwn(row, "selectionCursor"))));
  }
  return CERTIFICATE_STATES.includes(certificateState) && hasEcho && page.certificateState === certificateState &&
    validSelectionSnapshot(page) && items.every(row =>
      Object.hasOwn(row, "certificateState") && row.certificateState === certificateState);
}

export function matchesVersionSourcePage(
  { versionSource, reportMode, featureStatus, versionState, status, attention }: ClientFilters, page: ClientPage,
): boolean {
  if (page == null) return false;
  const { items, total, versionSourceCounts: counts, reportModeCounts } = page;
  const hasEcho = Object.hasOwn(page, "versionSource");
  if (!Object.hasOwn(page, "versionSourceCounts")) {
    return versionSource == null && !hasEcho &&
      !(Array.isArray(items) && items.some(row => row != null && Object.hasOwn(row, "versionSource")));
  }
  if (versionSource == null ? hasEcho : !hasEcho || !VERSION_SOURCES.includes(versionSource) ||
    page.versionSource !== versionSource || page.planned !== 0) return false;
  if (counts == null || typeof counts !== "object" || Object.keys(counts).length !== VERSION_SOURCES.length ||
    !VERSION_SOURCES.every(source => Object.hasOwn(counts, source) &&
      Number.isSafeInteger(counts[source]) && counts[source] >= 0)) return false;

  const sum = counts.desktop + counts.other + counts.unreported;
  const accepting = reportModeCounts?.accepting;
  const suspended = reportModeCounts?.suspended;
  if (!Number.isSafeInteger(sum) || accepting === undefined || suspended === undefined ||
    !Number.isSafeInteger(accepting) || accepting < 0 || !Number.isSafeInteger(suspended) || suspended < 0 ||
    accepting + suspended !== (versionSource == null ? sum : counts[versionSource])) return false;

  const limit = reportMode == null ? accepting + suspended : reportModeCounts?.[reportMode];
  const hasLaterFilter = featureStatus != null || versionState != null || status != null || attention === "only";
  if (limit === undefined || !Number.isSafeInteger(total) || total < 0 || !Array.isArray(items) || items.length > total ||
    (hasLaterFilter ? total > limit : total !== limit)) return false;

  const seen: Record<VersionSource, number> = { desktop: 0, other: 0, unreported: 0 };
  return items.every((row: DeviceRow) => {
    const source = row?.versionSource;
    if (source === undefined || !VERSION_SOURCES.includes(source) ||
      (versionSource != null && source !== versionSource)) return false;
    const time = row.lastReportAt;
    return (source === "unreported" ? time === null : typeof time === "string" && time.trim() !== "") &&
      ++seen[source] <= counts[source];
  });
}

export const VERSION_SOURCE_UNAVAILABLE = {
  ok: false, error: { status: 503, code: "unavailable", versionSourceMismatch: true },
} as const;
export const ASSIGNMENT_UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable", assignmentMismatch: true } } as const;
export const DESKTOP_CHANGE_UNAVAILABLE = {
  ok: false, error: { status: 503, code: "unavailable", desktopChangeMismatch: true },
} as const;
export const PREFLIGHT_CHANGE_UNAVAILABLE = {
  ok: false, error: { status: 503, code: "unavailable", preflightChangeMismatch: true },
} as const;
export const CERTIFICATE_STATE_UNAVAILABLE = {
  ok: false, error: { status: 503, code: "unavailable", certificateStateMismatch: true },
} as const;
export const POLICY_UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable", policyMismatch: true } } as const;

export type InventoryError =
  | { readonly status: 400; readonly code: "invalid-query" | "cursor-expired" }
  | { readonly status: 401; readonly code: "unauthenticated" }
  | { readonly status: 403; readonly code: "forbidden" | "no-membership" }
  | { readonly status: 404; readonly code: "not-found" }
  | { readonly status: 503; readonly code: "unavailable"; readonly policyMismatch?: true; readonly desktopChangeMismatch?: true; readonly preflightChangeMismatch?: true; readonly certificateStateMismatch?: true; readonly assignmentMismatch?: true; readonly versionSourceMismatch?: true };

export type InventoryResult<Value> =
  | { readonly ok: true; readonly data: Value }
  | { readonly ok: false; readonly error: InventoryError };

export interface MyLoginsPage {
  readonly scopeRevision: ScopeRevision;
  readonly revision: string;
  readonly startedAt: string;
  readonly otherCount: number;
  readonly latestOtherAt: string | null;
  readonly revokedCount: number;
}

export type MyLoginsResult = InventoryResult<MyLoginsPage>
  | { readonly ok: false; readonly error: { readonly status: 409; readonly code: "stale-logins" } };

export interface TeamBookPage {
  readonly scopeRevision: ScopeRevision;
  readonly asOf: string;
  readonly revision: string | null;
  readonly teams: readonly Option[];
  readonly coverage?: {
    readonly registered: number;
    readonly shared: number;
    readonly unshared: number;
  };
  readonly items: readonly {
    readonly grantId: string;
    readonly teamId: string;
    readonly teamLabel: string;
    readonly id: DeviceId;
    readonly siteId: string;
    readonly generation: number;
    readonly expiresAt: string;
  }[];
}

export interface TeamBookAuditQuery {
  readonly device: string | null;
  readonly team: string | null;
  readonly action: "share" | "revoke" | null;
  readonly cursor: string | null;
  readonly generation?: number;
  readonly site?: string;
  readonly grant?: string;
}

export interface TeamBookAuditItem {
  readonly action: NonNullable<TeamBookAuditQuery["action"]>;
  readonly recordedAt: string;
  readonly expiresAt: string;
  readonly id: DeviceId;
  readonly teamId: string;
  readonly siteId: string;
  readonly generation: number;
  readonly grantId: string;
  readonly actor: "self" | "admin";
}

export interface TeamBookAuditPage extends Omit<TeamBookAuditQuery, "cursor"> {
  readonly scopeRevision: ScopeRevision;
  readonly total: number;
  readonly items: readonly TeamBookAuditItem[];
  readonly nextCursor: string | null;
}

export type TeamBookCommand =
  | { readonly action: "share"; readonly revision: string; readonly id: DeviceId;
      readonly editVersion: string; readonly teamId: string }
  | { readonly action: "revoke"; readonly revision: string; readonly grantId: string };

export type TeamBookResult = InventoryResult<TeamBookPage>
  | { readonly ok: false; readonly error: { readonly status: 409; readonly code: "stale-team-book" } };

export type ReportControlResult = InventoryResult<ReportControl>
  | { readonly ok: false; readonly error: { readonly status: 409; readonly code: "stale-control" } };

export type FieldRecoveryResult = InventoryResult<FieldRecovery>
  | { readonly ok: false; readonly error: { readonly status: 400; readonly code: "invalid-field-recovery" }
    | { readonly status: 409; readonly code: "stale-field-recovery" } };

export type EnrollmentReviewResult = InventoryResult<EnrollmentReview>
  | { readonly ok: false; readonly error: { readonly status: 400; readonly code: "invalid-enrollment-review" }
    | { readonly status: 409; readonly code: "stale-enrollment-review" }
    | { readonly status: 409; readonly code: "stale-session" } };

export type EnrollmentProofResult = InventoryResult<EnrollmentProof>
  | { readonly ok: false; readonly error: { readonly status: 400; readonly code: "invalid-enrollment-proof" }
    | { readonly status: 409; readonly code: "stale-enrollment-proof" }
    | { readonly status: 409; readonly code: "stale-session" } };

export type EnrollmentExceptionResult = InventoryResult<EnrollmentException>
  | { readonly ok: false; readonly error: { readonly status: 400; readonly code: "invalid-enrollment-exception" }
    | { readonly status: 409; readonly code: "stale-enrollment-exception" } };

export type EnrollmentCodeResult = InventoryResult<EnrollmentCode>
  | { readonly ok: false; readonly error: { readonly status: 400; readonly code: "invalid-enrollment-code" }
    | { readonly status: 409; readonly code: "stale-enrollment-code" | "stale-session" } };

export type ReportWatchResult = InventoryResult<ReportWatchView>
  | { readonly ok: false; readonly error: { readonly status: 400; readonly code: "invalid-watch" } }
  | { readonly ok: false; readonly error: { readonly status: 409; readonly code: "stale-watch" } };

export type BatchWatchResult = InventoryResult<BatchWatchPage>
  | { readonly ok: false; readonly error: { readonly status: 400; readonly code: "invalid-watch-batch" } }
  | { readonly ok: false; readonly error: { readonly status: 409; readonly code: "stale-watch-batch" } };

export type BatchHistoryState = BatchWatchItem["state"] | "attention";

export interface BatchHistoryQuery {
  readonly device: string | null;
  readonly cursor: string | null;
  readonly state?: BatchHistoryState;
}

export interface BatchHistoryItem {
  readonly operationId: string;
  readonly startedAt: string;
  readonly targetCount: number;
  readonly snapshotHash: string;
}

export interface BatchHistoryPage {
  readonly scopeRevision: ScopeRevision;
  readonly state?: BatchHistoryState;
  readonly total: number;
  readonly items: readonly BatchHistoryItem[];
  readonly nextCursor: string | null;
}

export type BatchHistoryResult = InventoryResult<BatchHistoryPage>;

export type SiteReviewQueueStatus = "new" | "unclaimed" | "mine" | "other";

export interface SiteReviewQueueItem {
  readonly siteId: string;
  readonly cause: SiteDiagnostic["cause"];
  readonly affected: number;
  readonly status: SiteReviewQueueStatus;
  readonly changeRevision?: string;
  readonly escalation?: {
    readonly since: string;
    readonly level: "observing" | "review" | "priority";
  } | null;
}

export interface SiteReviewQueuePage {
  readonly scopeRevision: ScopeRevision;
  readonly asOf: string;
  readonly items: readonly SiteReviewQueueItem[];
}

export interface SiteReviewHistory {
  readonly observedAt: string;
  readonly reviewAt: string | null;
  readonly priorityAt: string | null;
}

export interface SiteReview {
  readonly siteId: string;
  readonly cause: SiteDiagnostic["cause"];
  readonly affected: number;
  readonly revision: string;
  readonly acknowledgedBy: string | null;
  readonly acknowledgedAt: string | null;
  readonly owner: string | null;
  readonly claimedAt: string | null;
  readonly history?: SiteReviewHistory | null;
}

export type SiteReviewResult = InventoryResult<SiteReview>
  | { readonly ok: false; readonly error: { readonly status: 409; readonly code: "stale-review" } };

export type PolicyModule = "terminal" | "clipboard.text-image";
export type PolicyPreviewModule = PolicyModule | "session.view-only";
export type PolicyAction = "deny" | "approval_required" | "allow";

export interface PolicyDraft {
  readonly module: PolicyPreviewModule;
  readonly organization: PolicyAction;
  readonly group: { readonly id: string; readonly action: PolicyAction } | null;
  readonly device: { readonly id: DeviceId; readonly action: PolicyAction } | null;
  readonly targets: readonly { readonly id: DeviceId; readonly editVersion: string }[];
}

export interface PolicyPreviewItem {
  readonly id: DeviceId;
  readonly generation: number;
  readonly groupId: string | null;
  readonly organization: PolicyAction;
  readonly group: PolicyAction | null;
  readonly device: PolicyAction | null;
  readonly proposed: PolicyAction;
  readonly conflict: boolean;
  readonly local: "unknown" | "allow" | "deny";
  readonly effective: "unknown" | PolicyAction;
  readonly observation?: { readonly version: number; readonly receivedAt: string };
}

export interface PolicyPreview {
  readonly scopeRevision: ScopeRevision;
  readonly module: PolicyPreviewModule;
  readonly items: readonly PolicyPreviewItem[];
}

export type PolicyPreviewResult = InventoryResult<PolicyPreview>
  | { readonly ok: false; readonly error: { readonly status: 400; readonly code: "invalid-preview" } }
  | { readonly ok: false; readonly error: { readonly status: 409; readonly code: "stale-preview" } };

export interface BulkPreflightRequest {
  readonly targets: readonly { readonly id: DeviceId; readonly editVersion: string }[];
}

export type BulkPreflightStatus =
  | "suspended" | "outage" | "never" | "stale" | "missing"
  | "insufficient" | "unknown" | "enough";

export interface PreflightVersionEvidence {
  readonly source: VersionSource;
  readonly version: string | null;
  readonly target: string | null;
  readonly state: VersionState;
  readonly receivedAt: string | null;
}

export interface BulkPreflightItem {
  readonly id: DeviceId;
  readonly generation: number;
  readonly os: DeviceOs;
  readonly status: BulkPreflightStatus;
  readonly preflight: PlatformPreflight | null;
  readonly versionEvidence?: PreflightVersionEvidence;
}

export interface BulkPreflightPage {
  readonly scopeRevision: ScopeRevision;
  readonly asOf: string;
  readonly items: readonly BulkPreflightItem[];
}

export type BulkPreflightResult = InventoryResult<BulkPreflightPage>
  | { readonly ok: false; readonly error:
      | { readonly status: 400; readonly code: "invalid-preflight-preview" }
      | { readonly status: 409; readonly code: "stale-preflight-preview" } };

export type SessionScenario = "anonymous" | "unaffiliated" | "viewer" | "admin";

/** Preview policy only. Real views use permissions returned by getSession. */
export function previewAccess(
  session: SessionScenario,
  feature?: keyof ManagementSession["permissions"],
): InventoryResult<ManagementSession["permissions"]> {
  if (session === "anonymous") return { ok: false, error: { status: 401, code: "unauthenticated" } };
  if (session === "unaffiliated") return { ok: false, error: { status: 403, code: "no-membership" } };
  const permissions = { clients: true, organization: session === "admin" };
  if (feature && !permissions[feature]) return { ok: false, error: { status: 403, code: "forbidden" } };
  return { ok: true, data: permissions };
}

/** Resolve only within authorized registered installations after feature checks. */
export function scopedDevice<Row extends DeviceRow>(rows: readonly Row[], id: DeviceId): InventoryResult<Row> {
  const device = rows.find(row => row.id === id);
  return device ? { ok: true, data: device } : { ok: false, error: { status: 404, code: "not-found" } };
}

export function registeredTotal(counts: ClientPage["counts"], status: ClientFilters["status"]): number {
  return status === null ? REPORT_STATES.reduce((sum, state) => sum + counts[state], 0) : counts[status];
}

export type InventoryOperation = "me" | "clients" | "detail";

export interface InventoryScenario {
  readonly session: SessionScenario;
  readonly scope: "primary" | "alternate";
  readonly scopeRevision: ScopeRevision;
  /** Simulates interruption at one fixture site. */
  readonly outage: boolean;
  /** Returns unavailable for the selected operation within an authorized scope. */
  readonly fail: InventoryOperation | null;
  /** Delays this request so the shell can exercise cancellation and late results. */
  readonly delayMs: number;
}

export interface LiveInventoryRequest {
  readonly signal?: AbortSignal;
}

export interface InventoryRequest extends LiveInventoryRequest {
  readonly scenario: InventoryScenario;
}

export interface ScopedInventoryRequest extends InventoryRequest {
  /** Caller revision from getSession. A stale page cursor returns cursor-expired. */
  readonly scopeRevision: ScopeRevision;
}

export type AssignmentField = "alias" | "group" | "owner";
export interface GroupImpactRequest {
  readonly targets: Assignment["targets"];
  readonly group: string | null;
}

export interface GroupImpactCounts {
  readonly inventory: number;
  readonly policy: number;
  readonly watches: number;
}

export interface GroupImpactPage {
  readonly scopeRevision: ScopeRevision;
  readonly asOf: string;
  readonly siteId: string;
  readonly group: string | null;
  readonly after: GroupImpactCounts;
  readonly items: readonly (GroupImpactRequest["targets"][number] & {
    readonly before: GroupImpactCounts;
    readonly changed: boolean;
    readonly teamShares?: number;
  })[];
}

export type GroupImpactResult = InventoryResult<GroupImpactPage>
  | { readonly ok: false; readonly error:
      | { readonly status: 400; readonly code: "invalid-assignment" }
      | { readonly status: 409; readonly code: "stale-assignment" } };

export interface Assignment {
  readonly targets: readonly { readonly id: DeviceId; readonly editVersion: string }[];
  readonly changes: Readonly<Partial<Record<AssignmentField, string | null>> & {
    tags?: readonly string[];
  }>;
}
export type AssignmentResult =
  | { readonly updated: number }
  | { readonly status: number };
export type Assign = (body: Assignment, scopeRevision: ScopeRevision, operationId?: string) => Promise<AssignmentResult>;

export interface AssignmentReceipt {
  readonly operationId: string;
  readonly completedAt: string;
  readonly snapshotHash: string;
  readonly updated: number;
  readonly targets: readonly {
    readonly id: DeviceId;
    readonly generation: number;
    readonly outcome: "updated" | "unchanged";
  }[];
}

export interface ReceiptQuery {
  readonly device: string;
  readonly operationId: string;
  readonly cursor: string | null;
}

export interface ReceiptSummary {
  readonly operationId: string;
  readonly completedAt: string;
  readonly targetCount: number;
  readonly updated: number;
  readonly snapshotHash: string;
}

export interface ReceiptPage {
  readonly scopeRevision: ScopeRevision;
  readonly total: number;
  readonly items: readonly ReceiptSummary[];
  readonly nextCursor: string | null;
}

export interface RelayAlertSummary {
  readonly scopeRevision: ScopeRevision;
  readonly asOf: string;
  readonly items: readonly { readonly pool: number; readonly affected: number; readonly lastAt: string }[];
}

export interface RelayIncidentSummary {
  readonly scopeRevision: ScopeRevision;
  readonly asOf: string;
  readonly items: readonly {
    readonly pool: number;
    readonly affected: number;
    readonly failed: number;
    readonly confirming: number;
    readonly unknown: number;
    readonly outage: number;
    readonly suspended: number;
    readonly lastFailureAt: string;
  }[];
}

export interface ServiceAuditSummaryItem {
  readonly action: "inventory:read" | "report-watches:read" | "policy-evidence:read";
  readonly ok: number;
  readonly denied: number;
  readonly invalidQuery: number;
  readonly cursorExpired: number;
  readonly returnedCount: number;
  readonly lastAt: string | null;
}

export interface ServiceAuditSummary {
  readonly scopeRevision: ScopeRevision;
  readonly siteId?: string;
  readonly asOf: string;
  readonly from: string;
  readonly items: readonly ServiceAuditSummaryItem[];
}

export interface GroupScope {
  readonly siteId: string;
  readonly groupId: string | null;
}

export interface GroupHealthQuery extends GroupScope {
  readonly includeBreakdown?: true;
  readonly includePolicy?: true;
}

export interface GroupPolicyCounts {
  readonly terminal: Readonly<Record<"same" | "different" | "unknown", number>>;
  readonly clipboard: GroupPolicyCounts["terminal"];
}

export interface GroupBreakdownRow {
  readonly groupId: string | null;
  readonly total: number;
  readonly reports: Readonly<Record<
    "suspended" | "outage" | "pending" | "never" | "delayed" | "longUnreported" | "normal", number
  >>;
  readonly versions: Readonly<Record<"below" | "met" | "unknown" | "unconfigured", number>>;
  readonly policyCounts?: GroupPolicyCounts;
}

export interface GroupHealth extends GroupBreakdownRow {
  readonly siteId: string;
  readonly scopeRevision: ScopeRevision;
  readonly asOf: string;
  readonly unassigned: number;
  readonly featureCounts?: Readonly<Record<FeatureId, Readonly<Record<FeatureStatus, number>>>>;
  readonly reportStates?: Readonly<Record<ReportState, number>>;
  readonly breakdown?: readonly GroupBreakdownRow[];
}

export type GroupBrowseFilter =
  | { readonly feature: FeatureId; readonly featureStatus: FeatureStatus }
  | { readonly status: ReportState; readonly reportMode?: "accepting" }
  | { readonly reportMode: "suspended" }
  | { readonly assignmentGap: "group" }
  | { readonly policyReport: PolicyReport; readonly assignmentGap?: "group" };

export type GroupChangeField = "alias" | "group" | "owner" | "tags";

export interface GroupChangesQuery extends GroupScope {
  readonly field: GroupChangeField | null;
  readonly device: DeviceId | null;
}

export interface GroupChangeItem {
  readonly id: DeviceId;
  readonly generation: number;
  readonly actorId: string;
  readonly receivedAt: string;
  readonly fields: readonly GroupChangeField[];
}

export interface GroupChangesPage extends GroupChangesQuery {
  readonly scopeRevision: ScopeRevision;
  readonly asOf: string;
  readonly hasMore: boolean;
  readonly items: readonly GroupChangeItem[];
}

export interface GroupRecoveriesQuery extends GroupScope {
  readonly phase: ReportRecovery["phase"] | null;
  readonly device: DeviceId | null;
  readonly includeCollection?: true;
  readonly includeImpact?: true;
}

export interface GroupRecoveryItem {
  readonly id: DeviceId;
  readonly generation: number;
  readonly lastReportAt: string;
  readonly recovery: ReportRecovery;
}

export interface GroupRecoveriesPage extends GroupRecoveriesQuery {
  readonly scopeRevision: ScopeRevision;
  readonly asOf: string;
  readonly from: string;
  readonly counts: Readonly<Record<ReportRecovery["phase"], number>>;
  readonly items: readonly GroupRecoveryItem[];
  readonly collectionOutage?: { readonly lastConfirmedAt: string | null } | null;
  readonly impact?: Readonly<Record<
    "total" | "normal" | "delayed" | "longUnreported" | "never" | "suspended" | "pending",
    number
  >> | null;
}

export type GroupPreflightReason = "space" | "windows" | "macos" | "linux" | "unknown" | "evidence" | "clear";
export type GroupPreflightGap = "suspended" | "outage" | "never" | "stale" | "missing";

export interface GroupPreflightQuery extends GroupScope {
  readonly reason: GroupPreflightReason | null;
  readonly device: string | null;
  readonly os?: DeviceOs;
  readonly gap?: GroupPreflightGap;
}

export interface GroupPreflightPage extends GroupPreflightQuery {
  readonly scopeRevision: ScopeRevision;
  readonly asOf: string;
  readonly total: number;
  readonly counts: Readonly<Record<GroupPreflightReason, number>>;
  readonly items: readonly BulkPreflightItem[];
}

export type MemberScopeRole = "admin" | "viewer";

export interface MemberScopeQuery {
  readonly role: MemberScopeRole | null;
  readonly siteId: string | null;
  readonly member: string | null;
  readonly cursor: string | null;
  readonly device?: string;
  readonly generation?: number;
  readonly team?: string;
  readonly name?: string;
  readonly grant?: string;
  readonly unassigned?: true;
  readonly deviceCounts?: true;
  readonly devicePresence?: "empty" | "present";
}

export type MemberScopeItem = {
  readonly id: string;
  readonly label: string;
  readonly teamIds?: readonly string[];
  readonly deviceCount?: number;
} & (
  | { readonly role: "admin"; readonly siteIds: null }
  | { readonly role: "viewer"; readonly siteIds: readonly string[] }
);

export interface MemberScopePage extends Omit<MemberScopeQuery, "cursor"> {
  readonly scopeRevision: ScopeRevision;
  readonly teams?: readonly { readonly id: string; readonly label: string }[];
  readonly counts: Readonly<Record<MemberScopeRole, number>>;
  readonly coverage?: { readonly total: number; readonly otherSites: number; readonly unassigned: number };
  readonly items: readonly MemberScopeItem[];
  readonly nextCursor: string | null;
}

export type AssetRecord =
  | { readonly kind: "planned"; readonly siteId: string; readonly name: string }
  | {
    readonly kind: "active";
    readonly siteId: string;
    readonly name: string;
    readonly generation: number;
    readonly lastReportAt: string | null;
    readonly suspended: boolean;
    readonly collectionOutage: boolean;
    readonly event: "registered" | "baseline" | "moved" | "replaced" | "reactivated";
    readonly recordedAt: string;
    readonly firstReceipt?: DeviceRecord["firstReceipt"];
  }
  | {
    readonly kind: "retired";
    readonly siteId: string;
    readonly generation: number;
    readonly retiredAt: string;
  };

export interface AssetLookup {
  readonly scopeRevision: ScopeRevision;
  readonly asOf: string;
  readonly id: string;
  readonly record: AssetRecord | null;
}

export interface AssetBatch {
  readonly scopeRevision: ScopeRevision;
  readonly asOf: string;
  readonly items: readonly { readonly id: string; readonly record: AssetRecord | null }[];
}

export interface Inventory<Request extends LiveInventoryRequest = InventoryRequest>
  extends RelayNoticeInventory, TrustRolloutInventory, EnrollmentHoldInventory {
  myLogins?(expected: MyLoginsPage | null, request: {
    readonly scopeRevision: ScopeRevision;
    readonly sessionRevision: string;
    readonly signal: AbortSignal;
  }): Promise<MyLoginsResult>;
  listTeamBookAudit?(query: TeamBookAuditQuery, request: {
    readonly scopeRevision: ScopeRevision;
    readonly signal: AbortSignal;
  }): Promise<InventoryResult<TeamBookAuditPage>>;
  teamBook?(body: TeamBookCommand | null, request: {
    readonly scopeRevision: ScopeRevision;
    readonly signal: AbortSignal;
    readonly admin: boolean;
    readonly includeCoverage?: true;
  }): Promise<TeamBookResult>;
  getAssetLookup?(id: string, request: {
    readonly scopeRevision: ScopeRevision;
    readonly signal: AbortSignal;
  }): Promise<InventoryResult<AssetLookup>>;
  getAssetBatch?(ids: readonly string[], request: LiveInventoryRequest & {
    readonly scopeRevision: ScopeRevision;
    readonly includeFirstReceipt?: true;
  }): Promise<InventoryResult<AssetBatch>>;
  listMemberScopes?(query: MemberScopeQuery, request: {
    readonly scopeRevision: ScopeRevision;
    readonly signal: AbortSignal;
  }): Promise<InventoryResult<MemberScopePage>>;
  getGroupRecoveries?(query: GroupRecoveriesQuery, request: {
    readonly scopeRevision: ScopeRevision;
    readonly signal: AbortSignal;
  }): Promise<InventoryResult<GroupRecoveriesPage>>;
  getGroupPreflight?(query: GroupPreflightQuery, request: {
    readonly scopeRevision: ScopeRevision;
    readonly signal: AbortSignal;
  }): Promise<InventoryResult<GroupPreflightPage>>;
  getGroupChanges?(query: GroupChangesQuery, request: {
    readonly scopeRevision: ScopeRevision;
    readonly signal: AbortSignal;
  }): Promise<InventoryResult<GroupChangesPage>>;
  getGroupHealth?(query: GroupHealthQuery, request: {
    readonly scopeRevision: ScopeRevision;
    readonly signal: AbortSignal;
  }): Promise<InventoryResult<GroupHealth>>;
  readonly assign?: Assign;
  getRelayAlerts?(request: LiveInventoryRequest & { readonly scopeRevision: ScopeRevision }): Promise<InventoryResult<RelayAlertSummary>>;
  getRelayIncidents?(request: LiveInventoryRequest & { readonly scopeRevision: ScopeRevision }): Promise<InventoryResult<RelayIncidentSummary>>;
  getServiceAuditSummary?(request: LiveInventoryRequest & {
    readonly scopeRevision: ScopeRevision;
    readonly siteId?: string;
  }): Promise<InventoryResult<ServiceAuditSummary>>;
  previewGroupImpact?(body: GroupImpactRequest, request: {
    readonly scopeRevision: ScopeRevision;
    readonly signal: AbortSignal;
    readonly includeTeamShares?: boolean;
  }): Promise<GroupImpactResult>;
  previewPreflight?(body: BulkPreflightRequest, request: LiveInventoryRequest & {
    readonly scopeRevision: ScopeRevision;
    readonly includeVersionEvidence?: boolean;
    readonly staleOnIdentityMismatch?: boolean;
  }): Promise<BulkPreflightResult>;
  previewPolicy?(body: PolicyDraft, request: LiveInventoryRequest & {
    readonly scopeRevision: ScopeRevision;
  }): Promise<PolicyPreviewResult>;
  controlReport?(id: DeviceId, body: { action: ReportControlAction; revision: string },
    request: LiveInventoryRequest & { readonly scopeRevision: ScopeRevision }): Promise<ReportControlResult>;
  fieldRecovery?(id: DeviceId, body: FieldRecoveryCommand | null,
    request: LiveInventoryRequest & { readonly scopeRevision: ScopeRevision }): Promise<FieldRecoveryResult>;
  reportWatch?(id: DeviceId, body: ReportWatchCommand | null,
    request: LiveInventoryRequest & { readonly scopeRevision: ScopeRevision; readonly includeAttempts?: boolean }): Promise<ReportWatchResult>;
  startWatchBatch?(body: BatchWatchRequest,
    request: LiveInventoryRequest & { readonly scopeRevision: ScopeRevision }): Promise<BatchWatchResult>;
  retryWatchBatch?(parentOperationId: string, body: BatchRetryRequest,
    request: LiveInventoryRequest & { readonly scopeRevision: ScopeRevision }): Promise<BatchWatchResult>;
  getWatchBatch?(operationId: string,
    request: LiveInventoryRequest & {
      readonly scopeRevision: ScopeRevision;
      readonly includeAttempts?: boolean;
      readonly includeFollowUp?: boolean;
      readonly includeBuilds?: boolean;
      readonly includeLinks?: boolean;
      readonly includeVersions?: boolean;
    }): Promise<BatchWatchResult>;
  getBatchDevice?(page: BatchWatchPage, id: DeviceId, request: {
    readonly scopeRevision: ScopeRevision;
    readonly signal: AbortSignal;
  }): Promise<InventoryResult<BatchDeviceDetail>>;
  listWatchBatches?(query: BatchHistoryQuery,
    request: LiveInventoryRequest & { readonly scopeRevision: ScopeRevision }): Promise<BatchHistoryResult>;
  listReportWatchAudit?(id: DeviceId, query: ReportWatchAuditQuery,
    request: LiveInventoryRequest & { readonly scopeRevision: ScopeRevision }): Promise<InventoryResult<ReportWatchAuditPage>>;
  listRetired?(query: RetiredQuery, request: LiveInventoryRequest & {
    readonly scopeRevision: ScopeRevision;
  }): Promise<InventoryResult<RetiredPage>>;
  enrollmentReview?(id: DeviceId, body: EnrollmentReviewCommand | null,
    request: LiveInventoryRequest & {
      readonly scopeRevision: ScopeRevision;
      readonly sessionRevision?: string | undefined;
    }): Promise<EnrollmentReviewResult>;
  enrollmentProof?(id: DeviceId, body: EnrollmentProofCommand | null,
    request: LiveInventoryRequest & {
      readonly scopeRevision: ScopeRevision;
      readonly sessionRevision?: string | undefined;
    }): Promise<EnrollmentProofResult>;
  issueEnrollmentCode?(id: DeviceId, body: EnrollmentCodeRequest,
    request: LiveInventoryRequest & {
      readonly scopeRevision: ScopeRevision;
      readonly sessionRevision?: string | undefined;
    }): Promise<EnrollmentCodeResult>;
  enrollmentCodeStatus?(id: DeviceId,
    request: LiveInventoryRequest & { readonly scopeRevision: ScopeRevision }): Promise<InventoryResult<EnrollmentCodeStatus>>;
  enrollmentCodeSummary?(ids: readonly DeviceId[],
    request: LiveInventoryRequest & { readonly scopeRevision: ScopeRevision }): Promise<InventoryResult<EnrollmentCodeSummary>>;
  listEnrollmentAudit?(query: EnrollmentAuditQuery,
    request: LiveInventoryRequest & { readonly scopeRevision: ScopeRevision }): Promise<InventoryResult<EnrollmentAuditPage>>;
  enrollmentException?(id: DeviceId, body: EnrollmentExceptionCommand | null,
    request: LiveInventoryRequest & { readonly scopeRevision: ScopeRevision }): Promise<EnrollmentExceptionResult>;
  enrollmentExceptionHistory?(id: DeviceId,
    request: LiveInventoryRequest & { readonly scopeRevision: ScopeRevision }): Promise<InventoryResult<EnrollmentExceptionHistory>>;
  listOnboarding?(query: OnboardingQuery, request: LiveInventoryRequest & {
    readonly scopeRevision: ScopeRevision;
  }): Promise<InventoryResult<OnboardingPage>>;
  listFieldRecovery?(query: FieldQueueQuery, request: LiveInventoryRequest & {
    readonly scopeRevision: ScopeRevision;
  }): Promise<InventoryResult<FieldQueuePage>>;
  getSiteReview?(siteId: string, request: LiveInventoryRequest & {
    readonly scopeRevision: ScopeRevision;
  }): Promise<SiteReviewResult>;
  getSiteReviewQueue?(request: {
    readonly scopeRevision: ScopeRevision;
    readonly signal: AbortSignal;
    readonly includeChanges?: boolean;
    readonly includeEscalation?: boolean;
  }): Promise<InventoryResult<SiteReviewQueuePage>>;
  reviewSite?(siteId: string, body: { action: "acknowledge" | "claim"; revision: string },
    request: LiveInventoryRequest & { readonly scopeRevision: ScopeRevision }): Promise<SiteReviewResult>;
  getReceipt?(operationId: string, request: LiveInventoryRequest & {
    readonly scopeRevision: ScopeRevision;
  }): Promise<InventoryResult<AssignmentReceipt>>;
  listReceipts?(query: ReceiptQuery, request: LiveInventoryRequest & {
    readonly scopeRevision: ScopeRevision;
  }): Promise<InventoryResult<ReceiptPage>>;
  getSession(request: Request): Promise<InventoryResult<ManagementSession>>;
  listClients(query: ClientQuery, request: Request & { readonly scopeRevision: ScopeRevision }): Promise<InventoryResult<ClientPage>>;
  getDevice(id: DeviceId, request: Request & {
    readonly scopeRevision: ScopeRevision;
    readonly includePolicy?: true;
    readonly includePolicyHistory?: true;
    readonly includeDesktopHistory?: true;
    readonly includePreflightHistory?: true;
    readonly includeFieldReturn?: true;
    readonly includeFirstReceipt?: true;
    readonly includeReportCertificate?: true;
  }): Promise<InventoryResult<{
    readonly scopeRevision: ScopeRevision;
    readonly device: DeviceRecord;
  }>>;
}
export interface SiteReviewAccess {
  readonly inventory: Pick<Inventory, "getSiteReview" | "reviewSite">;
  readonly scopeRevision: ScopeRevision;
  readonly onAccessError: (error: InventoryError) => void;
}

/**
 * W7 exports createInventory from tests/management/fixtures.ts.
 * Snapshot controls when called. Abort rejects with AbortError. Bind cursors to
 * query, scope, revision and asOf, break sort ties by ID, and hide out-of-scope
 * detail IDs behind the same 404 as unknown IDs.
 */
export type CreateInventory = () => Inventory;
export type LoadState<Value> =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly error: InventoryError }
  | { readonly kind: "ready"; readonly data: Value; readonly refreshing: boolean };

export interface PageControls {
  readonly number: number;
  readonly hasPrevious: boolean;
  readonly onPrevious: () => void;
  readonly onNext: () => void;
}

export interface PageSelection {
  /** Selected IDs on the current page. Opening a detail is tracked separately. */
  readonly ids: readonly DeviceId[];
  readonly onToggle: (id: DeviceId) => void;
  readonly onTogglePage: () => void;
  readonly totalSelected?: number;
  readonly onSelectAll?: () => void;
  readonly onClear?: () => void;
  readonly onCancel?: () => void;
  readonly collecting?: boolean;
  readonly message?: string;
}

/**
 * Views register focusable elements using callback refs. W2 owns focus moves
 * and scroll restoration, using the list heading if the opening row is gone.
 * W3 emits search changes after IME composition. W2 resets the page and fetches.
 */
export interface ManagementHomeProps {
  readonly siteReview?: SiteReviewAccess;
  readonly assignmentEditor?: import("react").ReactNode;
  readonly assignmentReceipt?: import("react").ReactNode;
  readonly filters: ClientFilters;
  readonly scope: ScopeOptions;
  readonly page: LoadState<ClientPage>;
  readonly pagination: PageControls;
  readonly selection: PageSelection;
  readonly activeDeviceId: DeviceId | null;
  readonly onFiltersChange: (filters: ClientFilters) => void;
  readonly onResetFilters: () => void;
  readonly onOpenDevice: (id: DeviceId) => void;
  readonly onRetry: () => void;
  readonly onRegisterHeading: (element: HTMLElement | null) => void;
  readonly onRegisterRow: (id: DeviceId, element: HTMLElement | null) => void;
}

export interface DeviceDetailProps {
  readonly canComparePreflight?: boolean;
  readonly assignmentEditor?: import("react").ReactNode;
  readonly assignmentReceipt?: import("react").ReactNode;
  readonly id: DeviceId;
  readonly detail: LoadState<DeviceRecord>;
  readonly layout: "panel" | "page";
  readonly onClose: () => void;
  readonly onRetry: () => void;
  readonly onRegisterHeading: (element: HTMLElement | null) => void;
}

export interface OrganizationViewProps {
  readonly assetLookup?: import("react").ReactNode;
  readonly memberScopes?: import("react").ReactNode;
  readonly siteReviewQueue?: import("react").ReactNode;
  readonly groupHealth?: import("react").ReactNode;
  readonly serviceAuditSummary?: import("react").ReactNode;
  readonly enrollmentAudit?: import("react").ReactNode;
  readonly onboardingQueue?: import("react").ReactNode;
  readonly retiredInventory?: import("react").ReactNode;
  readonly receiptHistory?: import("react").ReactNode;
  readonly organization: LoadState<ManagementSession>;
  readonly onRetry: () => void;
  readonly onBrowseClients?: (siteId: string, groupId: string | null, filter?: GroupBrowseFilter) => void;
}

export type LoginState =
  | { readonly kind: "checking" | "signed-out" | "no-membership" | "forbidden" }
  | { readonly kind: "error"; readonly error: InventoryError };

export interface LoginViewProps {
  readonly state: LoginState;
  readonly onSignIn: () => void;
  readonly onRetry: () => void;
  readonly onContactAdmin: () => void;
}
