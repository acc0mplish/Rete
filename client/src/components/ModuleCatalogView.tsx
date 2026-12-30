import { useState } from "react";
import { REGISTRY } from "../generated/moduleRegistry";
import { REASON_DISPLAY_ORDER, reasonLabel, reasonAction } from "../lib/reason-codes";
import { BuildModules } from "./BuildModules";
import { LocalToolSettings } from "./LocalToolSettings";
import "./moduleCatalog.css";

type Tab = "tools" | "build" | "registry" | "reasons";
const TABS: Tab[] = ["tools", "build", "registry", "reasons"];

export function ModuleCatalogView({ lang }: { lang: "ko" | "en" }) {
  const t = (ko: string, en: string) => (lang === "ko" ? ko : en);
  const [tab, setTab] = useState<Tab>("tools");
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("all");
  const labels: Record<Tab, string> = {
    tools: t("내 도구", "Tools"),
    build: t("빌드 경로", "Build routes"),
    registry: t("공식 레지스트리", "Registry"),
    reasons: t("사유 코드", "Reasons"),
  };

  const manifests = REGISTRY;
  const kinds = Array.from(new Set(manifests.map((m) => m.kind))).sort();
  const q = query.trim().toLowerCase();
  const filtered = manifests.filter((m) => {
    if (kind !== "all" && m.kind !== kind) return false;
    if (!q) return true;
    const platforms = Object.values(m.platforms).flat();
    return [m.id, m.kind, ...m.roles, ...platforms].join(" ").toLowerCase().includes(q);
  });

  const none = t("없음", "none");
  const join = (xs: readonly string[]) => xs.join(", ") || none;
  const defaultText = (on: boolean) =>
    t(`레지스트리 기본값: ${on ? "사용" : "미사용"} (실시간 상태 아님)`, `Registry default: ${on ? "enabled" : "disabled"} (not live)`);
  const reasons = REASON_DISPLAY_ORDER;

  return (
    <section className="rete-catalog" data-testid="module-catalog">
      <h1 className="page-title">{t("내 모듈 관리", "My modules")}</h1>
      <p className="catalog-count">
        {t(
          `레지스트리 ${manifests.length}개 · 기본 활성 ${manifests.filter((m) => m.defaultEnabled).length}개 (실시간 상태 아님)`,
          `${manifests.length} registry · ${manifests.filter((m) => m.defaultEnabled).length} default (not live)`,
        )}
      </p>
      <nav className="catalog-tabs" aria-label={t("모듈 관리 구역", "Module sections")}>
        {TABS.map((key) => (
          <button key={key} type="button" aria-pressed={tab === key} onClick={() => setTab(key)}>
            {labels[key]}
          </button>
        ))}
      </nav>
      {tab === "tools" && (
        <div className="rows">
          <LocalToolSettings lang={lang} hideBuild />
        </div>
      )}
      {tab === "build" && <BuildModules lang={lang} />}
      {tab === "registry" && (
        <>
          <div className="catalog-filters">
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("이름·ID·종류·플랫폼 검색", "Search name, ID, kind, platform")}
              aria-label={t("레지스트리 검색", "Search registry")}
            />
            <select value={kind} onChange={(e) => setKind(e.target.value)} aria-label={t("종류 필터", "Kind filter")}>
              <option value="all">{t("모든 종류", "All kinds")}</option>
              {kinds.map((k) => (
                <option key={k} value={k}>{k}</option>
              ))}
            </select>
          </div>
          <p className="catalog-count" aria-live="polite">
            {t(`총 ${filtered.length}개 / 전체 ${manifests.length}개`, `${filtered.length} of ${manifests.length} results`)}
          </p>
          <ul className="catalog-list">
            {filtered.map((m) => (
              <li key={m.id}>
                <code>{m.id}</code> <span className="catalog-kind">{m.kind}</span>{" "}
                <span className="catalog-default">{defaultText(m.defaultEnabled)}</span>
                <details>
                  <summary>{t("역할 · 플랫폼 · 의존성", "Roles, platforms & dependencies")}</summary>
                  <p>{t("역할", "Roles")}: {join(m.roles)}</p>
                  <p>
                    {t("플랫폼", "Platforms")}:{" "}
                    {Object.entries(m.platforms)
                      .filter(([, xs]) => xs.length > 0)
                      .map(([name, xs]) => `${name} [${join(xs)}]`)
                      .join(" · ") || none}
                  </p>
                  <p>{t("의존성", "Depends on")}: {join(m.dependsOn.map((d) => d.module))}</p>
                </details>
              </li>
            ))}
          </ul>
        </>
      )}
      {tab === "reasons" && (
        <ul className="catalog-list">
          {reasons.map((code) => (
            <li key={code}>
              <code>{code}</code> — <strong>{reasonLabel(code, lang)}</strong>
              <p>{reasonAction(code, lang)}</p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
