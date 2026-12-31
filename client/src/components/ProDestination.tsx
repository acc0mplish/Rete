// Pro 화면의 각 메뉴 목적지. 모든 내용은 실제 store와 전달된 노드에서만 가져온다.
import { lazy, Suspense, type ReactNode } from "react";
import { store } from "../lib/store";
import { GroupRooms, GroupTabs } from "./GroupSessions";
import { ModuleCatalogView } from "./ModuleCatalogView";
import { MyDevices } from "./MyDevices";
import type { ProPage } from "./ProRail";
import { SplitWorkspace } from "./SplitWorkspace";
import { SupportHub } from "./SupportHub";
import "./proDestination.css";
import "./clientSections.css";

const otpPolicy = typeof __RETE_OTP_POLICY__ === "undefined" ? null : __RETE_OTP_POLICY__;
const OtpPolicyStatus = import.meta.env.RETE_DESKTOP && otpPolicy ? lazy(() => import("./OtpPolicyStatus")) : null;

type ProDestinationProps = {
  page: Exclude<ProPage, "home">;
  lang: "ko" | "en";
  onHome: () => void;
  onPage: (page: ProPage) => void;
  history: ReactNode;
};

export function ProDestination({ page, lang, onHome, onPage, history }: ProDestinationProps) {
  const ko = lang === "ko";
  const hasHistory = history !== null && history !== undefined && history !== false && history !== "";
  const openSettings = () => {
    store.setSettingsSection("general");
    store.openSettings();
  };
  return (
    <section
      className="pro-destination"
      id={`rete-${page}`}
      tabIndex={-1}
      data-page={page}
      data-testid="pro-destination"
    >
      {page === "devices" && <MyDevices lang={lang} onHome={onHome} />}
      {(page === "multiview" || page === "terminal") && (
        <SplitWorkspace
          lang={lang}
          terminal={page === "terminal"}
          onDevices={() => onPage("devices")}
        />
      )}
      {(page === "support" || page === "portal" || page === "customer") && (
        <SupportHub page={page} lang={lang} onPage={onPage} />
      )}
      {page === "modules" && (
        <div className="settings rete-settings-redesign">
          <div className="settings-body">
            <div className="settings-page">
              <ModuleCatalogView lang={lang} />
            </div>
          </div>
        </div>
      )}
      {page === "otp-vault" && (
        <div className="pro-otp">
          <h1 className="pro-destination-title">{ko ? "OTP 관리" : "Manage OTP"}</h1>
          {OtpPolicyStatus && otpPolicy ? (
            <Suspense fallback={null}>
              <OtpPolicyStatus lang={lang} policy={otpPolicy} />
            </Suspense>
          ) : (
            <p className="pro-destination-empty" role="status">
              {ko
                ? "이 빌드에서는 OTP 정책을 사용할 수 없습니다."
                : "OTP policy is not available in this build."}
            </p>
          )}
        </div>
      )}
      {page === "history" && (
        <div className="pro-history">
          <h1 className="pro-destination-title">{ko ? "최근 기록" : "Recent history"}</h1>
          <div className="rete-history">
            {hasHistory ? history : (
              <div className="pro-history-disabled">
                <p className="pro-destination-empty" role="status">
                  {ko
                    ? "최근 기록이 비활성화되어 있습니다. 설정에서 로컬 기록을 켜면 최근 기록이 여기에 표시됩니다."
                    : "Recent history is disabled. Turn on local history in Settings to see recent history here."}
                </p>
                <button
                  type="button"
                  className="ghost-btn small"
                  data-testid="history-open-settings"
                  onClick={openSettings}
                >
                  {ko ? "설정 열기" : "Open settings"}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
      {page === "sessions" && (
        <div className="pro-sessions">
          <header className="pro-sessions-head">
            <h1 className="pro-destination-title">{ko ? "그룹 세션" : "Group sessions"}</h1>
            <button
              type="button"
              className="primary-btn"
              data-testid="sessions-new"
              onClick={onHome}
            >
              {ko ? "새 세션" : "New session"}
            </button>
          </header>
          <GroupsDestination ko={ko} />
        </div>
      )}
    </section>
  );
}

function GroupsDestination({ ko }: { ko: boolean }) {
  return (
    <div className="pro-groups">
      <GroupRooms ko={ko} />
      <GroupTabs ko={ko} />
    </div>
  );
}
