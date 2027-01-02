import { useEffect, useId, useRef, useState } from "react";
import {
  projectIncidentDelivery,
  type IncidentRead,
} from "../../../../management/incidentDelivery.ts";
import { IncidentDelivery } from "../IncidentDelivery.tsx";
import type { ManagementSession } from "../contracts.ts";
import "./monitoring.css";

type Locale = "ko" | "en";
type SoftwareStatus = "unreported" | "stale" | "reported" | "suspended";
type SoftwarePatch = "approved" | "update-required" | "unknown";

interface SoftwareProduct {
  readonly productId: string;
  readonly version: string;
  readonly patch: SoftwarePatch;
}

interface SoftwareItem {
  readonly id: string;
  readonly generation: number;
  readonly status: SoftwareStatus;
  readonly observedAt: number | null;
  readonly products: readonly SoftwareProduct[];
}

type ResourceStatus =
  | "loading"
  | "ready"
  | "unsupported"
  | "denied"
  | "expired"
  | "invalid"
  | "error";

interface ResourceState<Value> {
  readonly key: string;
  readonly status: ResourceStatus;
  readonly items: readonly Value[];
  readonly refreshing: boolean;
}

const INCIDENT_DELIVERIES_URL = "/api/management/incident-deliveries";
const SOFTWARE_LIVE_URL = "/api/management/software-live";
const SCOPE_REVISION_HEADER = "X-Rete-Scope-Revision";
const MAX_TIMESTAMP = 8_640_000_000_000_000;

const COPY = {
  ko: {
    title: "실시간 모니터링",
    search: "검색",
    searchPlaceholder: "장애, 기기, 제품 검색",
    refresh: "새로고침",
    refreshing: "새로고침 중…",
    loading: "불러오는 중…",
    denied: "접근 권한이 없거나 세션이 만료되어 결과를 표시하지 않습니다.",
    expired: "범위가 변경되어 결과를 표시하지 않습니다. 새로고침해 주세요.",
    invalid: "서버 응답 형식이 올바르지 않아 결과를 표시하지 않습니다.",
    error: "정보를 불러오지 못했습니다.",
    incidentsTitle: "장애 현황",
    softwareTitle: "소프트웨어 현황",
    noIncidents: "표시할 장애가 없습니다.",
    noSoftware: "표시할 소프트웨어 기기가 없습니다.",
    noResults: "검색 결과가 없습니다.",
    generation: (value: string) => `세대 ${value}`,
    observedAt: "관측 시각",
    noObservation: "관측 기록 없음",
    reportingStatus: "보고 상태",
    noProducts: "보고된 제품 정보가 없습니다.",
    productsTitle: "제품별 패치 상태",
    versionUnreported: "버전 미보고",
    assigned: "배정됨",
    unassigned: "미배정",
    zone: "KST",
    sources: {
      api: "관리 API 장애",
      database: "데이터베이스 장애",
      worker: "작업 처리기 장애",
      collector: "수집기 장애",
      relay: "중계 장애",
      device: "기기 보고 장애",
    },
    states: {
      open: "처리 대기",
      acknowledged: "확인됨",
      resolved: "해결됨",
    },
    softwareStatus: {
      unreported: "미보고",
      stale: "보고 지연",
      reported: "보고됨",
      suspended: "보고 중지",
    },
    softwarePatch: {
      approved: "승인됨",
      "update-required": "업데이트 필요",
      unknown: "판정 불명",
    },
    recoveryKinds: {
      "device-streak": "기기 정상 보고 연속 확인",
      "monitor-streak": "운영 점검 연속 성공",
      confirmed: "복구 확인",
    },
  },
  en: {
    title: "Live monitoring",
    search: "Search",
    searchPlaceholder: "Search incidents, devices, products",
    refresh: "Refresh",
    refreshing: "Refreshing…",
    loading: "Loading…",
    denied: "Access is denied or the session has expired, so results are hidden.",
    expired: "The scope changed, so results are hidden. Refresh to try again.",
    invalid: "The server response is malformed, so results are hidden.",
    error: "Could not load this information.",
    incidentsTitle: "Incident status",
    softwareTitle: "Software status",
    noIncidents: "No incidents to display.",
    noSoftware: "No software devices to display.",
    noResults: "No matching results.",
    generation: (value: string) => `Generation ${value}`,
    observedAt: "Observed at",
    noObservation: "No observation recorded",
    reportingStatus: "Reporting status",
    noProducts: "No product details reported.",
    productsTitle: "Product patch status",
    versionUnreported: "Version not reported",
    assigned: "Assigned",
    unassigned: "Unassigned",
    zone: "UTC",
    sources: {
      api: "Management API outage",
      database: "Database outage",
      worker: "Worker outage",
      collector: "Collector outage",
      relay: "Relay outage",
      device: "Device reporting incident",
    },
    states: {
      open: "Open",
      acknowledged: "Acknowledged",
      resolved: "Resolved",
    },
    softwareStatus: {
      unreported: "Unreported",
      stale: "Stale",
      reported: "Reported",
      suspended: "Suspended",
    },
    softwarePatch: {
      approved: "Approved",
      "update-required": "Update required",
      unknown: "Unknown",
    },
    recoveryKinds: {
      "device-streak": "Consecutive healthy device reports",
      "monitor-streak": "Consecutive successful operational checks",
      confirmed: "Recovery confirmed",
    },
  },
} as const;

const DATE_TIME = {
  ko: new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    dateStyle: "medium",
    timeStyle: "medium",
  }),
  en: new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    dateStyle: "medium",
    timeStyle: "medium",
  }),
} as const;

const SOFTWARE_STATUSES: readonly SoftwareStatus[] = ["unreported", "stale", "reported", "suspended"];
const SOFTWARE_PATCHES: readonly SoftwarePatch[] = ["approved", "update-required", "unknown"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && Math.abs(value) <= MAX_TIMESTAMP;
}

function isIdentifier(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength &&
    !/[\u0000-\u001f\u007f]/.test(value);
}

function parseIncidentPayload(payload: unknown, authorityKey: string): readonly IncidentRead[] | null {
  if (!isRecord(payload) || !Array.isArray(payload.items)) return null;
  const items: IncidentRead[] = [];
  const seen = new Set<string>();
  for (const raw of payload.items) {
    if (!isRecord(raw)) return null;
    const id = raw.id;
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id) || seen.has(id)) return null;
    const incident = raw as unknown as IncidentRead;
    const projected = projectIncidentDelivery({
      authorityKey,
      incidentId: id,
      read: { authorityKey, incident },
    });
    if (!projected) return null;
    seen.add(id);
    items.push(incident);
  }
  return items;
}

function parseSoftwarePayload(payload: unknown): readonly SoftwareItem[] | null {
  if (!isRecord(payload) || !Array.isArray(payload.items)) return null;
  const items: SoftwareItem[] = [];
  const seen = new Set<string>();
  for (const raw of payload.items) {
    if (!isRecord(raw)) return null;
    const { id, generation, status, observedAt, products } = raw;
    if (!isIdentifier(id, 128) || seen.has(id)) return null;
    if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) return null;
    if (typeof status !== "string" || !SOFTWARE_STATUSES.includes(status as SoftwareStatus)) return null;
    let normalizedObservedAt: number | null;
    if (observedAt === null) normalizedObservedAt = null;
    else if (isTimestamp(observedAt) && observedAt >= 0) normalizedObservedAt = observedAt;
    else return null;
    if (!Array.isArray(products)) return null;

    const productIds = new Set<string>();
    const normalizedProducts: SoftwareProduct[] = [];
    for (const rawProduct of products) {
      if (!isRecord(rawProduct)) return null;
      const { productId, version, patch } = rawProduct;
      if (!isIdentifier(productId, 128) || productIds.has(productId)) return null;
      if (typeof version !== "string" || version.length > 128 || /[\u0000-\u001f\u007f]/.test(version)) return null;
      if (typeof patch !== "string" || !SOFTWARE_PATCHES.includes(patch as SoftwarePatch)) return null;
      productIds.add(productId);
      normalizedProducts.push({ productId, version, patch: patch as SoftwarePatch });
    }

    seen.add(id);
    items.push({
      id,
      generation,
      status: status as SoftwareStatus,
      observedAt: normalizedObservedAt,
      products: normalizedProducts,
    });
  }
  return items;
}

async function isGenericConflict(response: Response): Promise<boolean> {
  try {
    const payload: unknown = await response.json();
    return isRecord(payload) && payload.code === "conflict";
  } catch {
    return false;
  }
}

async function readResponse<Value>(
  response: Response,
  key: string,
  validate: (payload: unknown) => readonly Value[] | null,
): Promise<ResourceState<Value>> {
  const settled = { key, refreshing: false } as const;
  if (response.status === 404) return { ...settled, status: "unsupported", items: [] };
  if (response.status === 401 || response.status === 403) return { ...settled, status: "denied", items: [] };
  if (response.status === 409) return { ...settled, status: "expired", items: [] };
  if (!response.ok) return { ...settled, status: "error", items: [] };

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { ...settled, status: "invalid", items: [] };
  }
  const items = validate(payload);
  if (items === null) return { ...settled, status: "invalid", items: [] };
  return { ...settled, status: "ready", items };
}

function loadingState<Value>(key: string): ResourceState<Value> {
  return { key, status: "loading", items: [], refreshing: false };
}

function deniedState<Value>(key: string): ResourceState<Value> {
  return { key, status: "denied", items: [], refreshing: false };
}

function expiredState<Value>(key: string): ResourceState<Value> {
  return { key, status: "expired", items: [], refreshing: false };
}

function beginRefresh<Value>(
  previous: ResourceState<Value>,
  authorityKey: string,
  keyChanged: boolean,
): ResourceState<Value> {
  if (!keyChanged && previous.key === authorityKey) {
    if (previous.status === "ready") return { ...previous, refreshing: true };
    if (previous.status === "loading" || previous.status === "unsupported") return previous;
  }
  return loadingState(authorityKey);
}

function useMonitoringResources(
  authorityKey: string,
  scopeRevision: string,
  refreshToken: number,
  onSessionLost?: () => void,
): {
  readonly incidents: ResourceState<IncidentRead>;
  readonly software: ResourceState<SoftwareItem>;
} {
  const [incidents, setIncidents] = useState<ResourceState<IncidentRead>>(() => loadingState(authorityKey));
  const [software, setSoftware] = useState<ResourceState<SoftwareItem>>(() => loadingState(authorityKey));
  const startedKey = useRef<string>(authorityKey);
  const latestKey = useRef<string>(authorityKey);
  latestKey.current = authorityKey;
  const onSessionLostRef = useRef(onSessionLost);
  onSessionLostRef.current = onSessionLost;

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    let authLost = false;
    const keyChanged = startedKey.current !== authorityKey;
    startedKey.current = authorityKey;

    setIncidents(previous => beginRefresh(previous, authorityKey, keyChanged));
    setSoftware(previous => beginRefresh(previous, authorityKey, keyChanged));

    const handleAuthLost = (status: "denied" | "expired") => {
      if (!active || authLost) return;
      authLost = true;
      const next = status === "expired" ? expiredState : deniedState;
      setIncidents(next<IncidentRead>(authorityKey));
      setSoftware(next<SoftwareItem>(authorityKey));
      controller.abort();
      if (latestKey.current === authorityKey) onSessionLostRef.current?.();
    };

    async function loadResource<Value>(
      url: string,
      validate: (payload: unknown) => readonly Value[] | null,
      apply: (next: ResourceState<Value>) => void,
    ): Promise<void> {
      let next: ResourceState<Value>;
      try {
        const response = await fetch(url, {
          method: "GET",
          credentials: "same-origin",
          cache: "no-store",
          headers: {
            Accept: "application/json",
            [SCOPE_REVISION_HEADER]: scopeRevision,
          },
          signal: controller.signal,
        });
        if (!active || authLost) return;
        if (response.status === 401 || response.status === 403) {
          handleAuthLost("denied");
          return;
        }
        if (response.status === 409) {
          const genericConflict = await isGenericConflict(response);
          if (!active || authLost || controller.signal.aborted) return;
          if (genericConflict) {
            apply({ key: authorityKey, status: "error", items: [], refreshing: false });
            return;
          }
          handleAuthLost("expired");
          return;
        }
        next = await readResponse(response, authorityKey, validate);
      } catch {
        if (!active || authLost || controller.signal.aborted) return;
        next = { key: authorityKey, status: "error", items: [], refreshing: false };
      }
      if (!active || authLost || controller.signal.aborted) return;
      apply(next);
    }

    void loadResource<IncidentRead>(
      INCIDENT_DELIVERIES_URL,
      payload => parseIncidentPayload(payload, authorityKey),
      next => setIncidents(next),
    );
    void loadResource<SoftwareItem>(
      SOFTWARE_LIVE_URL,
      parseSoftwarePayload,
      next => setSoftware(next),
    );

    return () => {
      active = false;
      controller.abort();
    };
  }, [authorityKey, refreshToken, scopeRevision]);

  return {
    incidents: incidents.key === authorityKey ? incidents : loadingState(authorityKey),
    software: software.key === authorityKey ? software : loadingState(authorityKey),
  };
}

function tokenize(query: string): readonly string[] {
  return query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
}

function matchesQuery(haystack: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const normalized = haystack.toLowerCase();
  return tokens.every(token => normalized.includes(token));
}

const RECOVERY_KINDS = ["device-streak", "monitor-streak", "confirmed"] as const;
type RecoveryKind = (typeof RECOVERY_KINDS)[number];

function recoveryKindText(locale: Locale, kind: string): string {
  if (!RECOVERY_KINDS.includes(kind as RecoveryKind)) return kind;
  return COPY[locale].recoveryKinds[kind as RecoveryKind];
}

function incidentSearchText(incident: IncidentRead, locale: Locale): string {
  const copy = COPY[locale];
  const recoveryKind = incident.recovery?.kind;
  return [
    incident.id,
    incident.source,
    copy.sources[incident.source],
    incident.state,
    copy.states[incident.state],
    incident.assignee === null ? copy.unassigned : `${copy.assigned} ${incident.assignee}`,
    recoveryKind ? String(recoveryKind) : "",
    recoveryKind ? recoveryKindText(locale, String(recoveryKind)) : "",
  ].join(" ");
}

function softwareSearchText(item: SoftwareItem, locale: Locale): string {
  const copy = COPY[locale];
  return [
    item.id,
    String(item.generation),
    item.status,
    copy.softwareStatus[item.status],
    ...item.products.map(product =>
      `${product.productId} ${product.version} ${product.patch} ${copy.softwarePatch[product.patch]}`),
  ].join(" ");
}

function sessionIdentity(session: ManagementSession): string {
  return JSON.stringify([
    session.organization?.id ?? null,
    session.organization?.label ?? null,
    session.principal?.id ?? null,
    session.principal?.role ?? null,
    session.scopeRevision ?? null,
    session.permissions?.organization === true,
    session.permissions?.clients === true,
  ]);
}

function PanelStatus({ status, locale }: { readonly status: ResourceStatus; readonly locale: Locale }) {
  const copy = COPY[locale];
  if (status === "loading") {
    return <p className="rm-monitoring-status" role="status">{copy.loading}</p>;
  }
  if (status === "denied") {
    return (
      <p className="rm-monitoring-status" role="status">
        {copy.denied}
      </p>
    );
  }
  if (status === "expired") {
    return (
      <p className="rm-monitoring-status" role="status">
        {copy.expired}
      </p>
    );
  }
  if (status === "invalid") {
    return (
      <p className="rm-monitoring-status" role="alert">
        {copy.invalid}
      </p>
    );
  }
  if (status === "error") {
    return <p className="rm-monitoring-status" role="alert">{copy.error}</p>;
  }
  return null;
}

function MonitoringPanels({
  session,
  ko,
  onSessionLost,
}: {
  readonly session: ManagementSession;
  readonly ko: boolean;
  readonly onSessionLost?: () => void;
}) {
  const headingId = useId();
  const incidentHeadingId = useId();
  const softwareHeadingId = useId();
  const [query, setQuery] = useState("");
  const [refreshToken, setRefreshToken] = useState(0);

  const locale: Locale = ko ? "ko" : "en";
  const copy = COPY[locale];
  const scopeRevision = session.scopeRevision;
  const authorityKey = `monitoring:${session.organization?.id ?? ""}:${scopeRevision}`;

  const { incidents: incidentState, software: softwareState } = useMonitoringResources(
    authorityKey,
    scopeRevision,
    refreshToken,
    onSessionLost,
  );

  if (incidentState.status === "unsupported" && softwareState.status === "unsupported") return null;

  const tokens = tokenize(query);
  const incidents = incidentState.status === "ready"
    ? incidentState.items.filter(incident => matchesQuery(incidentSearchText(incident, locale), tokens))
    : [];
  const software = softwareState.status === "ready"
    ? softwareState.items.filter(item => matchesQuery(softwareSearchText(item, locale), tokens))
    : [];
  const refreshing =
    (incidentState.status === "ready" && incidentState.refreshing) ||
    (softwareState.status === "ready" && softwareState.refreshing);

  return (
    <section className="rm-monitoring" lang={locale} aria-labelledby={headingId}>
      <header className="rm-monitoring-header">
        <h2 id={headingId}>{copy.title}</h2>
        <div className="rm-monitoring-controls">
          <label className="rm-monitoring-search">
            <span>{copy.search}</span>
            <input
              type="search"
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder={copy.searchPlaceholder}
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <button
            type="button"
            className="rm-monitoring-refresh"
            data-testid="monitoring-refresh"
            onClick={() => setRefreshToken(value => value + 1)}
          >
            {copy.refresh}
          </button>
        </div>
      </header>

      {refreshing && <p className="rm-monitoring-status" role="status">{copy.refreshing}</p>}

      <div className="rm-monitoring-panels">
        {incidentState.status !== "unsupported" && (
          <section
            className="rm-monitoring-panel"
            data-testid="live-incidents"
            lang={locale}
            aria-labelledby={incidentHeadingId}
            aria-busy={incidentState.status === "loading" || incidentState.refreshing}
          >
            <h3 id={incidentHeadingId}>{copy.incidentsTitle}</h3>
            {incidentState.status === "ready" ? (
              incidents.length === 0 ? (
                <p className="rm-monitoring-status">
                  {incidentState.items.length === 0 ? copy.noIncidents : copy.noResults}
                </p>
              ) : (
                <ul className="rm-monitoring-list">
                  {incidents.map(incident => (
                    <li key={incident.id}>
                      <p className="rm-monitoring-item-id">{incident.id}</p>
                      <IncidentDelivery
                        locale={locale}
                        authorityKey={authorityKey}
                        incidentId={incident.id}
                        read={{ authorityKey, incident }}
                      />
                    </li>
                  ))}
                </ul>
              )
            ) : (
              <PanelStatus status={incidentState.status} locale={locale} />
            )}
          </section>
        )}

        {softwareState.status !== "unsupported" && (
          <section
            className="rm-monitoring-panel"
            data-testid="live-software"
            lang={locale}
            aria-labelledby={softwareHeadingId}
            aria-busy={softwareState.status === "loading" || softwareState.refreshing}
          >
            <h3 id={softwareHeadingId}>{copy.softwareTitle}</h3>
            {softwareState.status === "ready" ? (
              software.length === 0 ? (
                <p className="rm-monitoring-status">
                  {softwareState.items.length === 0 ? copy.noSoftware : copy.noResults}
                </p>
              ) : (
                <ul className="rm-monitoring-list">
                  {software.map(item => {
                    const observedAt = item.observedAt;
                    return (
                    <li key={item.id} className="rm-software-device">
                      <header>
                        <h4>{item.id}</h4>
                        <span className="rm-software-generation">{copy.generation(String(item.generation))}</span>
                      </header>
                      <dl>
                        <div>
                          <dt>{copy.reportingStatus}</dt>
                          <dd data-testid="software-status">{copy.softwareStatus[item.status]}</dd>
                        </div>
                        <div>
                          <dt>{copy.observedAt}</dt>
                          <dd data-testid="software-observed-at">
                            {observedAt === null ? copy.noObservation : (
                              <time dateTime={new Date(observedAt).toISOString()}>
                                {DATE_TIME[locale].format(observedAt)} ({copy.zone})
                              </time>
                            )}
                          </dd>
                        </div>
                      </dl>
                      {item.products.length === 0 ? (
                        <p className="rm-monitoring-status">{copy.noProducts}</p>
                      ) : (
                        <>
                          <h5>{copy.productsTitle}</h5>
                          <ul className="rm-software-products">
                            {item.products.map(product => (
                              <li key={product.productId}>
                                <span data-testid="software-product">{product.productId}</span>
                                <span data-testid="software-version">
                                  {product.version || copy.versionUnreported}
                                </span>
                                <span
                                  className={`rm-software-patch rm-software-patch-${product.patch}`}
                                  data-testid="software-patch"
                                >
                                  {copy.softwarePatch[product.patch]}
                                </span>
                              </li>
                            ))}
                          </ul>
                        </>
                      )}
                    </li>
                    );
                  })}
                </ul>
              )
            ) : (
              <PanelStatus status={softwareState.status} locale={locale} />
            )}
          </section>
        )}
      </div>
    </section>
  );
}

export function Monitoring({
  session,
  ko = true,
  onSessionLost,
}: {
  readonly session: ManagementSession;
  readonly ko?: boolean;
  readonly onSessionLost?: () => void;
}) {
  const isOrganizationAdmin = session?.permissions?.organization === true;
  if (!isOrganizationAdmin || typeof session.scopeRevision !== "string") return null;
  return (
    <MonitoringPanels
      key={sessionIdentity(session)}
      session={session}
      ko={ko}
      onSessionLost={onSessionLost}
    />
  );
}
