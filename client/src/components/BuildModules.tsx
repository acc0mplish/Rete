import { useId, useState } from "react";
import { MODULE_ROUTE_CATALOG } from "../modules/route-catalog";
import { BUILD_PROFILE, EXCLUDED_MODULE_IDS, isModuleRouteActive } from "../modules/runtime";
import "./buildModules.css";

type Language = "ko" | "en";

const COPY: Record<Language, {
  title: string;
  note: string;
  profile: string;
  searchLabel: string;
  searchPlaceholder: string;
  count: (shown: number, total: number) => string;
  listLabel: string;
  empty: string;
  included: string;
  excluded: string;
  routeIncluded: string;
  routeExcluded: string;
}> = {
  ko: {
    title: "빌드 모듈",
    note: "컴파일된 빌드의 읽기 전용 상태입니다. 런타임 권한이나 사용 가능 여부는 나타내지 않습니다.",
    profile: "빌드 프로필",
    searchLabel: "빌드 모듈 검색",
    searchPlaceholder: "모듈 또는 청크 검색",
    count: (shown, total) => `${total}개 중 ${shown}개`,
    listLabel: "빌드 모듈 상태",
    empty: "일치하는 모듈이 없습니다.",
    included: "빌드에 포함",
    excluded: "빌드에서 제외",
    routeIncluded: "경로 포함",
    routeExcluded: "경로 미포함",
  },
  en: {
    title: "Build modules",
    note: "Read-only status from the compiled build. Not runtime permissions or availability.",
    profile: "Build profile",
    searchLabel: "Search build modules",
    searchPlaceholder: "Search modules or chunks",
    count: (shown, total) => `${shown} of ${total}`,
    listLabel: "Build module status",
    empty: "No matching modules.",
    included: "Included in build",
    excluded: "Excluded from build",
    routeIncluded: "Route in build",
    routeExcluded: "Route not in build",
  },
};

export function BuildModules({ lang }: { lang: Language }) {
  const copy = COPY[lang];
  const [query, setQuery] = useState("");
  const titleId = useId();
  const searchId = useId();
  const listId = useId();
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const rows = MODULE_ROUTE_CATALOG.map((spec) => ({
    spec,
    excluded: EXCLUDED_MODULE_IDS.some((id) => id === spec.module),
    routeActive: isModuleRouteActive(spec.module),
  }));
  const visible = rows.filter(({ spec, excluded, routeActive }) => {
    if (terms.length === 0) return true;
    const text = [
      spec.module,
      spec.chunk,
      spec.entry,
      excluded ? copy.excluded : copy.included,
      routeActive ? copy.routeIncluded : copy.routeExcluded,
    ].join(" ").toLowerCase();
    return terms.every((term) => text.includes(term));
  });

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
        <span className="bm-count" data-testid="build-modules-count" aria-live="polite">
          {copy.count(visible.length, rows.length)}
        </span>
      </div>
      {visible.length === 0 ? (
        <p className="bm-empty" data-testid="build-modules-empty" role="status">{copy.empty}</p>
      ) : (
        <ul className="bm-list" id={listId} data-testid="build-modules-list" aria-label={copy.listLabel}>
          {visible.map(({ spec, excluded, routeActive }) => (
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
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
