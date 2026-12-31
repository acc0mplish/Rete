import { useEffect, useId, useRef, useState } from "react";
import {
  projectIncidentDelivery,
  type IncidentRead,
  type IncidentSource,
  type IncidentState,
} from "../../../../management/incidentDelivery.ts";
import { IncidentDelivery } from "../IncidentDelivery.tsx";
import type { ManagementSession } from "../contracts.ts";
import "./monitoring.css";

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

const INCIDENT_SOURCE_KO: Readonly<Record<IncidentSource, string>> = {
  api: "관리 API 장애",
  database: "데이터베이스 장애",
  worker: "작업 처리기 장애",
  collector: "수집기 장애",
  relay: "중계 장애",
  device: "기기 보고 장애",
};

const INCIDENT_STATE_KO: Readonly<Record<IncidentState, string>> = {
  open: "처리 대기",
  acknowledged: "확인됨",
  resolved: "해결됨",
};

const SOFTWARE_STATUS_KO: Readonly<Record<SoftwareStatus, string>> = {
  unreported: "미보고",
  stale: "보고 지연",
  reported: "보고됨",
  suspended: "보고 중지",
};

const SOFTWARE_PATCH_KO: Readonly<Record<SoftwarePatch, string>> = {
  approved: "승인됨",
  "update-required": "업데이트 필요",
  unknown: "판정 불명",
};

const SOFTWARE_STATUSES: readonly SoftwareStatus[] = ["unreported", "stale", "reported", "suspended"];
const SOFTWARE_PATCHES: readonly SoftwarePatch[] = ["approved", "update-required", "unknown"];

const seoulDateTime = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul",
  dateStyle: "medium",
  timeStyle: "medium",
});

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

function useScopedRead<Value>(
  url: string,
  scopeRevision: string,
  authorityKey: string,
  refreshToken: number,
  validate: (payload: unknown) => readonly Value[] | null,
): ResourceState<Value> {
  const validateRef = useRef(validate);
  validateRef.current = validate;
  const [state, setState] = useState<ResourceState<Value>>({
    key: authorityKey,
    status: "loading",
    items: [],
    refreshing: false,
  });
  const startedKey = useRef<string>(authorityKey);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const keyChanged = startedKey.current !== authorityKey;
    startedKey.current = authorityKey;

    setState(previous => {
      if (!keyChanged && previous.key === authorityKey) {
        if (previous.status === "ready") return { ...previous, refreshing: true };
        if (previous.status === "loading" || previous.status === "unsupported") return previous;
      }
      return { key: authorityKey, status: "loading", items: [], refreshing: false };
    });

    void (async () => {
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
        next = await readResponse(response, authorityKey, validateRef.current);
      } catch {
        if (!active || controller.signal.aborted) return;
        next = { key: authorityKey, status: "error", items: [], refreshing: false };
      }
      if (!active || controller.signal.aborted) return;
      setState(next);
    })();

    return () => {
      active = false;
      controller.abort();
    };
  }, [authorityKey, refreshToken, scopeRevision, url]);

  return state;
}

function tokenize(query: string): readonly string[] {
  return query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
}

function matchesQuery(haystack: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const normalized = haystack.toLowerCase();
  return tokens.every(token => normalized.includes(token));
}

function incidentSearchText(incident: IncidentRead): string {
  return [
    incident.id,
    incident.source,
    INCIDENT_SOURCE_KO[incident.source],
    incident.state,
    INCIDENT_STATE_KO[incident.state],
    incident.assignee === null ? "미배정" : `배정됨 ${incident.assignee}`,
    incident.recovery?.kind ?? "",
  ].join(" ");
}

function softwareSearchText(item: SoftwareItem): string {
  return [
    item.id,
    String(item.generation),
    item.status,
    SOFTWARE_STATUS_KO[item.status],
    ...item.products.map(product =>
      `${product.productId} ${product.version} ${product.patch} ${SOFTWARE_PATCH_KO[product.patch]}`),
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

function PanelStatus({ status }: { readonly status: ResourceStatus }) {
  if (status === "loading") {
    return <p className="rm-monitoring-status" role="status">불러오는 중…</p>;
  }
  if (status === "denied") {
    return (
      <p className="rm-monitoring-status" role="status">
        접근 권한이 없거나 세션이 만료되어 결과를 표시하지 않습니다.
      </p>
    );
  }
  if (status === "expired") {
    return (
      <p className="rm-monitoring-status" role="status">
        범위가 변경되어 결과를 표시하지 않습니다. 새로고침해 주세요.
      </p>
    );
  }
  if (status === "invalid") {
    return (
      <p className="rm-monitoring-status" role="alert">
        서버 응답 형식이 올바르지 않아 결과를 표시하지 않습니다.
      </p>
    );
  }
  if (status === "error") {
    return <p className="rm-monitoring-status" role="alert">정보를 불러오지 못했습니다.</p>;
  }
  return null;
}

function MonitoringPanels({ session }: { readonly session: ManagementSession }) {
  const headingId = useId();
  const incidentHeadingId = useId();
  const softwareHeadingId = useId();
  const [query, setQuery] = useState("");
  const [refreshToken, setRefreshToken] = useState(0);

  const scopeRevision = session.scopeRevision;
  const authorityKey = `monitoring:${session.organization?.id ?? ""}:${scopeRevision}`;

  const incidentState = useScopedRead<IncidentRead>(
    INCIDENT_DELIVERIES_URL,
    scopeRevision,
    authorityKey,
    refreshToken,
    payload => parseIncidentPayload(payload, authorityKey),
  );
  const softwareState = useScopedRead<SoftwareItem>(
    SOFTWARE_LIVE_URL,
    scopeRevision,
    authorityKey,
    refreshToken,
    parseSoftwarePayload,
  );

  if (incidentState.status === "unsupported" && softwareState.status === "unsupported") return null;

  const tokens = tokenize(query);
  const incidents = incidentState.status === "ready"
    ? incidentState.items.filter(incident => matchesQuery(incidentSearchText(incident), tokens))
    : [];
  const software = softwareState.status === "ready"
    ? softwareState.items.filter(item => matchesQuery(softwareSearchText(item), tokens))
    : [];
  const refreshing =
    (incidentState.status === "ready" && incidentState.refreshing) ||
    (softwareState.status === "ready" && softwareState.refreshing);

  return (
    <section className="rm-monitoring" lang="ko" aria-labelledby={headingId}>
      <header className="rm-monitoring-header">
        <h2 id={headingId}>실시간 모니터링</h2>
        <div className="rm-monitoring-controls">
          <label className="rm-monitoring-search">
            <span>검색</span>
            <input
              type="search"
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder="장애, 기기, 제품 검색"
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
            새로고침
          </button>
        </div>
      </header>

      {refreshing && <p className="rm-monitoring-status" role="status">새로고침 중…</p>}

      <div className="rm-monitoring-panels">
        {incidentState.status !== "unsupported" && (
          <section
            className="rm-monitoring-panel"
            data-testid="live-incidents"
            lang="ko"
            aria-labelledby={incidentHeadingId}
            aria-busy={incidentState.status === "loading" || incidentState.refreshing}
          >
            <h3 id={incidentHeadingId}>장애 현황</h3>
            {incidentState.status === "ready" ? (
              incidents.length === 0 ? (
                <p className="rm-monitoring-status">
                  {incidentState.items.length === 0 ? "표시할 장애가 없습니다." : "검색 결과가 없습니다."}
                </p>
              ) : (
                <ul className="rm-monitoring-list">
                  {incidents.map(incident => (
                    <li key={incident.id}>
                      <p className="rm-monitoring-item-id">{incident.id}</p>
                      <IncidentDelivery
                        locale="ko"
                        authorityKey={authorityKey}
                        incidentId={incident.id}
                        read={{ authorityKey, incident }}
                      />
                    </li>
                  ))}
                </ul>
              )
            ) : (
              <PanelStatus status={incidentState.status} />
            )}
          </section>
        )}

        {softwareState.status !== "unsupported" && (
          <section
            className="rm-monitoring-panel"
            data-testid="live-software"
            lang="ko"
            aria-labelledby={softwareHeadingId}
            aria-busy={softwareState.status === "loading" || softwareState.refreshing}
          >
            <h3 id={softwareHeadingId}>소프트웨어 현황</h3>
            {softwareState.status === "ready" ? (
              software.length === 0 ? (
                <p className="rm-monitoring-status">
                  {softwareState.items.length === 0 ? "표시할 소프트웨어 기기가 없습니다." : "검색 결과가 없습니다."}
                </p>
              ) : (
                <ul className="rm-monitoring-list">
                  {software.map(item => {
                    const observedAt = item.observedAt;
                    return (
                    <li key={item.id} className="rm-software-device">
                      <header>
                        <h4>{item.id}</h4>
                        <span className="rm-software-generation">세대 {item.generation}</span>
                      </header>
                      <dl>
                        <div>
                          <dt>보고 상태</dt>
                          <dd data-testid="software-status">{SOFTWARE_STATUS_KO[item.status]}</dd>
                        </div>
                        <div>
                          <dt>관측 시각</dt>
                          <dd data-testid="software-observed-at">
                            {observedAt === null ? "관측 기록 없음" : (
                              <time dateTime={new Date(observedAt).toISOString()}>
                                {seoulDateTime.format(observedAt)} (KST)
                              </time>
                            )}
                          </dd>
                        </div>
                      </dl>
                      {item.products.length === 0 ? (
                        <p className="rm-monitoring-status">보고된 제품 정보가 없습니다.</p>
                      ) : (
                        <>
                          <h5>제품별 패치 상태</h5>
                          <ul className="rm-software-products">
                            {item.products.map(product => (
                              <li key={product.productId}>
                                <span data-testid="software-product">{product.productId}</span>
                                <span data-testid="software-version">
                                  {product.version || "버전 미보고"}
                                </span>
                                <span
                                  className={`rm-software-patch rm-software-patch-${product.patch}`}
                                  data-testid="software-patch"
                                >
                                  {SOFTWARE_PATCH_KO[product.patch]}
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
              <PanelStatus status={softwareState.status} />
            )}
          </section>
        )}
      </div>
    </section>
  );
}

export function Monitoring({ session }: { readonly session: ManagementSession }) {
  const isOrganizationAdmin = session?.permissions?.organization === true;
  if (!isOrganizationAdmin || typeof session.scopeRevision !== "string") return null;
  return <MonitoringPanels key={sessionIdentity(session)} session={session} />;
}
