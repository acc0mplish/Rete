import { Children, useId, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import "./organizationNavigation.css";
import { useWorkspaceLanguage } from "./workspaceLanguage.ts";

const labels = {
  asset: "설치본 찾기",
  health: "사업장·그룹 상태",
  review: "사업장 점검",
  onboarding: "첫 보고 대기",
  retired: "퇴역 기기",
  enrollment: "등록 감사",
  members: "구성원 조회 범위",
  receipts: "분류 결과",
  service: "서비스 감사",
  overview: "세션·관리 범위",
} as const;

type Destination = keyof typeof labels;

const englishLabels: Record<Destination, string> = {
  asset: "Find installations",
  health: "Worksite & group status",
  review: "Worksite review",
  onboarding: "Awaiting first report",
  retired: "Retired devices",
  enrollment: "Enrollment audit",
  members: "Member visibility scope",
  receipts: "Classification results",
  service: "Service audit",
  overview: "Session & management scope",
};

const groups = [
  { label: "기기 관리", destinations: ["asset", "health", "review"] },
  { label: "등록 관리", destinations: ["onboarding", "retired", "enrollment"] },
  { label: "권한과 이력", destinations: ["members", "receipts", "service", "overview"] },
] as const;

const englishGroupLabels: Record<(typeof groups)[number]["label"], string> = {
  "기기 관리": "Device management",
  "등록 관리": "Registration management",
  "권한과 이력": "Permissions & history",
};

function focusAndScroll(element: HTMLElement) {
  const content = element.closest<HTMLElement>(".rc-content");
  element.focus({ preventScroll: true });
  if (content) {
    const visible = content.getBoundingClientRect();
    content.scrollTo({
      top: content.scrollTop + element.getBoundingClientRect().top - visible.top - 8,
      behavior: "instant",
    });
  } else {
    const controls = element.closest(".rete-ms-body")?.querySelector(".rete-ms-controls");
    const offset = controls?.getBoundingClientRect().height ?? 0;
    window.scrollTo({
      top: window.scrollY + element.getBoundingClientRect().top - offset - 8,
      behavior: "instant",
    });
  }
}

export function useOrganizationNavigation(
  panels: Readonly<Record<Exclude<Destination, "overview">, ReactNode>>,
  allowed: boolean,
) {
  const language = useWorkspaceLanguage();
  const english = language === "en";
  const destinationLabel = (key: Destination) => (english ? englishLabels[key] : labels[key]);
  const groupLabel = (label: (typeof groups)[number]["label"]) => (english ? englishGroupLabels[label] : label);
  const id = useId();
  const [active, setActive] = useState<Destination | null>(null);
  const available = new Set(
    (Object.keys(panels) as (keyof typeof panels)[]).filter(key => Children.toArray(panels[key]).length > 0),
  );
  const showNavigation = allowed && available.size > 0;
  const canJump = (key: Destination) => showNavigation && (key === "overview" || available.has(key));
  if (active !== null && !canJump(active)) setActive(null);

  const jumpId = (key: Destination) => `${id}-jump-${key}`;
  const targetId = (key: Destination) => `${id}-target-${key}`;

  function jump(key: Destination) {
    const target = document.getElementById(targetId(key));
    if (!target || !canJump(key)) return;
    flushSync(() => setActive(key));
    focusAndScroll(target);
  }

  function returnToJump(key: Destination) {
    flushSync(() => setActive(null));
    const button = document.getElementById(jumpId(key));
    if (button) focusAndScroll(button);
  }

  const navigation = showNavigation && (
    <nav className="org-jumps" aria-label={english ? "Organization task shortcuts" : "조직 업무 바로가기"} data-testid="org-jumps">
      {groups.map(group => {
        const destinations = group.destinations.filter(canJump);
        if (destinations.length === 0) return null;
        return (
          <div key={group.label} className="org-jumps__group">
            <h2>{groupLabel(group.label)}</h2>
            <div className="org-jumps__links">
              {destinations.map(key => (
                <button key={key} id={jumpId(key)} type="button" className="org-jumps__link"
                  data-testid={`org-jump-${key}`} aria-controls={targetId(key)}
                  aria-current={active === key ? "location" : undefined} onClick={() => jump(key)}>
                  {destinationLabel(key)}
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </nav>
  );

  function destination(key: Destination, children: ReactNode) {
    if (key !== "overview" && !available.has(key)) return null;
    return (
      <div key={key} id={targetId(key)} className="org-destination" data-testid={`org-target-${key}`}
        tabIndex={-1} role="group" aria-label={destinationLabel(key)}>
        {active === key && canJump(key) && (
          <div className="org-destination__bar">
            <button type="button" className="org-jumps__return" data-testid="org-return"
              onClick={() => returnToJump(key)}>
              {english ? "Back to task list" : "업무 목록으로"}
            </button>
          </div>
        )}
        {children}
      </div>
    );
  }

  return { navigation, destination, showNavigation };
}
