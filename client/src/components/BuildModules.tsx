import { useId, useState } from "react";
import { MODULE_ROUTE_CATALOG } from "../modules/route-catalog";
import { BUILD_PROFILE, EXCLUDED_MODULE_IDS, isModuleRouteActive } from "../modules/runtime";
import { moduleUiRegistration } from "../modules/ui-registry";
import "./buildModules.css";

type Language = "ko" | "en";
type Filter = "all" | "excluded";

const COPY: Record<Language, {
  title: string;
  note: string;
  profile: string;
  searchLabel: string;
  searchPlaceholder: string;
  filterLabel: string;
  filterAll: string;
  filterExcluded: string;
  clear: string;
  count: (shown: number, total: number) => string;
  listLabel: string;
  empty: string;
  included: string;
  excluded: string;
  routeIncluded: string;
  routeExcluded: string;
  details: string;
  controllerPlatforms: string;
  hostPlatforms: string;
  policyTags: string;
  entitlement: string;
  none: string;
  metadataNote: string;
}> = {
  ko: {
    title: "빌드 모듈",
    note: "컴파일된 빌드의 읽기 전용 상태입니다. 런타임 권한이나 사용 가능 여부는 나타내지 않습니다.",
    profile: "빌드 프로필",
    searchLabel: "빌드 모듈 검색",
    searchPlaceholder: "모듈, 청크 또는 플랫폼 검색",
    filterLabel: "빌드 상태 필터",
    filterAll: "전체",
    filterExcluded: "제외됨",
    clear: "검색 지우기",
    count: (shown, total) => `${total}개 중 ${shown}개`,
    listLabel: "빌드 모듈 상태",
    empty: "일치하는 모듈이 없습니다.",
    included: "빌드에 포함",
    excluded: "빌드에서 제외",
    routeIncluded: "경로 포함",
    routeExcluded: "경로 미포함",
    details: "세부 정보",
    controllerPlatforms: "컨트롤러 플랫폼",
    hostPlatforms: "호스트 플랫폼",
    policyTags: "정책 태그",
    entitlement: "권한 상품",
    none: "없음",
    metadataNote: "매니페스트 메타데이터이며 런타임 권한이 아닙니다.",
  },
  en: {
    title: "Build modules",
    note: "Read-only status from the compiled build. Not runtime permissions or availability.",
    profile: "Build profile",
    searchLabel: "Search build modules",
    searchPlaceholder: "Search modules, chunks, or platforms",
    filterLabel: "Filter by build status",
    filterAll: "All",
    filterExcluded: "Excluded",
    clear: "Clear search",
    count: (shown, total) => `${shown} of ${total}`,
    listLabel: "Build module status",
    empty: "No matching modules.",
    included: "Included in build",
    excluded: "Excluded from build",
    routeIncluded: "Route in build",
    routeExcluded: "Route not in build",
    details: "Details",
    controllerPlatforms: "Controller platforms",
    hostPlatforms: "Host platforms",
    policyTags: "Policy tags",
    entitlement: "Entitlement",
    none: "None",
    metadataNote: "Manifest metadata, not runtime permissions.",
  },
};

export function BuildModules({ lang }: { lang: Language }) {
  const copy = COPY[lang];
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const titleId = useId();
  const searchId = useId();
  const filterId = useId();
  const listId = useId();
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const rows = MODULE_ROUTE_CATALOG.map((spec) => ({
    spec,
    manifest: moduleUiRegistration(spec.module)?.manifest,
    excluded: EXCLUDED_MODULE_IDS.some((id) => id === spec.module) || !isModuleRouteActive(spec.module),
    routeActive: isModuleRouteActive(spec.module),
  }));
  const visible = rows.filter(({ spec, manifest, excluded, routeActive }) => {
    if (filter === "excluded" && !excluded) return false;
    if (terms.length === 0) return true;
    const text = [
      spec.module,
      spec.chunk,
      spec.entry,
      excluded ? copy.excluded : copy.included,
      routeActive ? copy.routeIncluded : copy.routeExcluded,
      ...(manifest?.platforms.controller ?? []),
      ...(manifest?.platforms.host ?? []),
    ].join(" ").toLowerCase();
    return terms.every((term) => text.includes(term));
  });
  const filtered = query.trim().length > 0 || filter !== "all";

  return (
    <section className="bm-panel" data-testid="build-modules" aria-labelledby={titleId}>
      <div className="bm-head">
        <div className="bm-head-text">
          <h3 className="bm-title" id={titleId}>{copy.title}</h3>
          <p className="bm-note">{copy.note}</p>
        </div>
        <span className="bm-profile" data-testid="build-modules-profile">
          {copy.profile}: {BUILD_PROFILE}
        </span>
      </div>
      <div className="bm-tools">
        <label className="bm-sr-only" htmlFor={searchId}>{copy.searchLabel}</label>
        <input
          id={searchId}
          className="bm-search"
          data-testid="build-modules-search"
          type="search"
          value={query}
          placeholder={copy.searchPlaceholder}
          autoComplete="off"
          spellCheck={false}
          aria-controls={visible.length === 0 ? undefined : listId}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
        <label className="bm-sr-only" htmlFor={filterId}>{copy.filterLabel}</label>
        <select
          id={filterId}
          className="bm-filter"
          data-testid="build-modules-filter"
          value={filter}
          onChange={(event) => setFilter(event.currentTarget.value as Filter)}
        >
          <option value="all">{copy.filterAll}</option>
          <option value="excluded">{copy.filterExcluded}</option>
        </select>
        <span className="bm-count" data-testid="build-modules-count" aria-live="polite">
          {copy.count(visible.length, rows.length)}
        </span>
      </div>
      {visible.length === 0 ? (
        <div className="bm-empty-wrap">
          <p className="bm-empty" data-testid="build-modules-empty" role="status">{copy.empty}</p>
          {filtered ? (
            <button
              type="button"
              className="bm-clear"
              data-testid="build-modules-clear"
              onClick={() => {
                setQuery("");
                setFilter("all");
              }}
            >
              {copy.clear}
            </button>
          ) : null}
        </div>
      ) : (
        <ul className="bm-list" id={listId} data-testid="build-modules-list" aria-label={copy.listLabel}>
          {visible.map(({ spec, manifest, excluded, routeActive }) => (
            <li
              key={spec.module}
              className="bm-item"
              data-testid={`build-module-${spec.module}`}
              data-build={excluded ? "excluded" : "included"}
              data-route={routeActive ? "active" : "inactive"}
            >
              <div className="bm-item-text">
                <span className="bm-id">{spec.module}</span>
                <span className="bm-chunk">{spec.chunk}</span>
              </div>
              <div className="bm-badges">
                <span className={`bm-badge ${excluded ? "bm-badge--excluded" : "bm-badge--included"}`}>
                  {excluded ? copy.excluded : copy.included}
                </span>
                <span className={`bm-badge ${routeActive ? "bm-badge--route-on" : "bm-badge--route-off"}`}>
                  {routeActive ? copy.routeIncluded : copy.routeExcluded}
                </span>
              </div>
              {manifest ? (
                <details className="bm-details" data-testid={`build-module-details-${spec.module}`}>
                  <summary className="bm-summary">{copy.details}</summary>
                  <dl className="bm-meta">
                    <div className="bm-meta-row">
                      <dt>{copy.controllerPlatforms}</dt>
                      <dd>{manifest.platforms.controller.length > 0 ? manifest.platforms.controller.join(", ") : copy.none}</dd>
                    </div>
                    <div className="bm-meta-row">
                      <dt>{copy.hostPlatforms}</dt>
                      <dd>{manifest.platforms.host.length > 0 ? manifest.platforms.host.join(", ") : copy.none}</dd>
                    </div>
                    {manifest.policyTags.length > 0 ? (
                      <div className="bm-meta-row">
                        <dt>{copy.policyTags}</dt>
                        <dd>{manifest.policyTags.join(", ")}</dd>
                      </div>
                    ) : null}
                    {manifest.entitlement ? (
                      <div className="bm-meta-row">
                        <dt>{copy.entitlement}</dt>
                        <dd>{manifest.entitlement}</dd>
                      </div>
                    ) : null}
                  </dl>
                  <p className="bm-meta-note">{copy.metadataNote}</p>
                </details>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
