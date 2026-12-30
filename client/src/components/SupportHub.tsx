import {
  lazy,
  Suspense,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import type { Topic } from "../lib/portalHandoff";
import reteDesignCss from "./reteDesign.css?inline";
import portalCss from "../support/portal.css?inline";
import supportBrandCss from "../support/supportBrand.css?inline";
import referenceParityCss from "../support/referenceParity.css?inline";
import customerCss from "../customer/customer.css?inline";
import customerBrandCss from "../customer/customerBrand.css?inline";

type HubLang = "ko" | "en";
type EmbeddedPage = "portal" | "customer";

export interface SupportHubProps {
  page: "support" | EmbeddedPage;
  lang: HubLang;
  onPage: (p: EmbeddedPage) => void;
}

const SupportPortal = lazy(() =>
  import("../support/SupportView").then((module) => ({ default: module.SupportPortal })),
);
const CustomerClient = lazy(() =>
  import("../customer/CustomerView").then((module) => ({ default: module.CustomerClient })),
);

const UNAVAILABLE_VALUE = "\u2014";
// The ticket feed is not wired up yet. Keep a valid handoff topic until a real
// crosslink supplies one (Topic is a named union owned by portalHandoff).
const INITIAL_TOPIC: Topic = "apple";

const SHADOW_HOST_STYLE: CSSProperties = {
  display: "block",
  width: "100%",
  minWidth: 0,
  minHeight: "100%",
};

const STATS = [
  { id: "invite", ko: "상담원 발급 1회용 고객 초대 번호", en: "One-time customer invite code" },
  { id: "waiting", ko: "대기 중 요청", en: "Waiting requests" },
  { id: "connected", ko: "진행 중 지원", en: "Active support" },
] as const;

type RequestFilter = "all" | "pending" | "done";

const FILTERS: ReadonlyArray<{ id: RequestFilter; ko: string; en: string }> = [
  { id: "all", ko: "전체", en: "All" },
  { id: "pending", ko: "대기·진행", en: "Waiting · In progress" },
  { id: "done", ko: "완료", en: "Completed" },
];

function SupportDesk({ lang, onPage }: { lang: HubLang; onPage: (p: EmbeddedPage) => void }) {
  const ko = lang === "ko";
  const [filter, setFilter] = useState<RequestFilter>("all");

  return (
    <section
      className="support-desk"
      data-testid="agent-support-desk"
      aria-labelledby="support-desk-title"
    >
      <header className="support-desk-header">
        <div className="support-desk-heading">
          <h1 id="support-desk-title">{ko ? "고객지원" : "Customer support"}</h1>
          <p>
            {ko
              ? "고객 원격지원 요청을 확인하고 고객 포털과 고객 클라이언트로 이동합니다."
              : "Review customer remote support requests and move between the customer portal and customer client."}
          </p>
        </div>
        <div className="client-section-actions">
          <button
            type="button"
            className="support-desk-action"
            data-testid="open-customer-portal-from-desk"
            onClick={() => onPage("portal")}
          >
            {ko ? "고객 포털 열기" : "Open customer portal"}
          </button>
          <button
            type="button"
            className="support-desk-action"
            data-testid="open-customer-client-from-desk"
            onClick={() => onPage("customer")}
          >
            {ko ? "고객 클라이언트 열기" : "Open customer client"}
          </button>
        </div>
      </header>

      <div
        className="support-stats"
        role="group"
        aria-label={ko ? "지원 현황" : "Support overview"}
      >
        {STATS.map((stat) => (
          <div
            key={stat.id}
            className="support-stat support-stat-card support-stats-card"
            data-stat={stat.id}
          >
            <span className="support-stat-label">{ko ? stat.ko : stat.en}</span>
            {stat.id === "invite" ? (
              <>
                <strong
                  className="support-stat-value"
                  aria-label={ko ? "상담원 발급 1회용 고객 초대 번호" : "One-time customer invite code"}
                >
                  {"••• •••"}
                </strong>
                <span
                  className="support-stat-note"
                  style={{ opacity: 0.65, fontSize: "0.8em" }}
                >
                  {ko ? "발급 서비스 미연결" : "Issuance unavailable"}
                </span>
              </>
            ) : (
              <strong
                className="support-stat-value"
                aria-label={ko ? "티켓 피드 연결 전" : "Ticket feed unavailable"}
              >
                {UNAVAILABLE_VALUE}
              </strong>
            )}
          </div>
        ))}
      </div>

      <section className="support-requests" aria-labelledby="support-requests-title">
        <div className="support-requests-header">
          <h2 id="support-requests-title">
            {ko ? "접수된 고객 원격지원 요청" : "Received customer remote support requests"}
          </h2>
          <div
            className="support-filters"
            role="group"
            aria-label={ko ? "요청 상태 필터" : "Request status filter"}
          >
            {FILTERS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`support-filter${filter === item.id ? " is-active" : ""}`}
                data-filter={item.id}
                aria-pressed={filter === item.id}
                onClick={() => setFilter(item.id)}
              >
                {ko ? item.ko : item.en}
              </button>
            ))}
          </div>
        </div>

        <div className="support-empty support-requests-empty" role="status" aria-live="polite">
          <strong>{ko ? "요청 목록을 불러올 수 없습니다" : "Request list unavailable"}</strong>
          <p>
            {ko
              ? "티켓 피드가 연결되지 않아 접수·대기·연결 현황과 요청 목록을 표시할 수 없습니다."
              : "The ticket feed is unavailable, so received, waiting and connected counts and requests cannot be shown."}
          </p>
        </div>
      </section>
    </section>
  );
}

function portalStyles(): string {
  return [reteDesignCss, portalCss, supportBrandCss, referenceParityCss].join("\n");
}

function customerStyles(): string {
  return [reteDesignCss, customerCss, customerBrandCss].join("\n");
}

export function SupportHub({ page, lang, onPage }: SupportHubProps) {
  const embedded = page !== "support";

  // The parent page owns the selected embedded view so navigation stays in sync.
  const view = page;

  // Crosslinks carry the language and topic with them, so keep both locally
  // instead of dropping them when the embedded view toggles.
  const [embeddedLang, setEmbeddedLang] = useState<HubLang>(lang);
  const [previousLang, setPreviousLang] = useState(lang);
  if (previousLang !== lang) {
    setPreviousLang(lang);
    setEmbeddedLang(lang);
  }
  const [topic, setTopic] = useState<Topic>(INITIAL_TOPIC);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const [shadowMount, setShadowMount] = useState<{ host: HTMLDivElement; root: ShadowRoot } | null>(
    null,
  );

  // Attach once and reuse the host's existing root. In StrictMode the effect
  // runs setup/cleanup/setup on the same DOM host; keeping the root (and never
  // clearing the portal target) avoids detaching or remounting the portal.
  useLayoutEffect(() => {
    if (!embedded) return;
    const host = hostRef.current;
    if (!host) return;
    let root = host.shadowRoot;
    if (!root) {
      if (typeof host.attachShadow !== "function") return;
      root = host.attachShadow({ mode: "open" });
    }
    setShadowMount((current) =>
      current && current.host === host && current.root === root ? current : { host, root },
    );
  }, [embedded]);

  const handleCustomer = useCallback((nextTopic: Topic, nextLang: HubLang) => {
    setTopic(nextTopic);
    setEmbeddedLang(nextLang);
    onPage("customer");
  }, [onPage]);

  const handleSupport = useCallback((nextTopic: Topic, nextLang: HubLang) => {
    setTopic(nextTopic);
    setEmbeddedLang(nextLang);
    onPage("portal");
  }, [onPage]);


  if (!embedded) {
    return <SupportDesk lang={lang} onPage={onPage} />;
  }

  const styles = view === "portal" ? portalStyles() : customerStyles();
  const content = (
    <>
      <style data-support-hub-styles="">{styles}</style>
      <Suspense
        fallback={
          <div className="support-hub-loading" role="status">
            {embeddedLang === "ko" ? "불러오는 중…" : "Loading…"}
          </div>
        }
      >
        {view === "portal" ? (
          <SupportPortal
            handoff={{ topic, lang: embeddedLang }}
            onCustomer={handleCustomer}
          />
        ) : (
          <CustomerClient
            handoff={{ topic, lang: embeddedLang }}
            onSupport={handleSupport}
          />
        )}
      </Suspense>
    </>
  );

  const activeRoot =
    shadowMount && shadowMount.host === hostRef.current ? shadowMount.root : null;

  return (
    <div
      ref={hostRef}
      className="support-hub-shadow-host"
      data-testid="support-hub-shadow-host"
      data-page={view}
      style={SHADOW_HOST_STYLE}
    >
      {activeRoot ? createPortal(content, activeRoot) : null}
    </div>
  );
}
