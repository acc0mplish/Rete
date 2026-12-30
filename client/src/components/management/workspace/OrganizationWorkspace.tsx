import { useId, useLayoutEffect, useState } from "react";
import { createDeviceTransport } from "../../../../management/scopedDevices/transport.ts";
import { createWorkspaceAccess } from "../../../../management/workspace/access.ts";
import { endsWorkspace } from "../../../../management/workspace/model.ts";
import { createTeamTransport } from "../../../../management/workspace/teamTransport.ts";
import { OrganizationView } from "../OrganizationView.tsx";
import { DevicePanel, DeviceProvider } from "../scopedDevices/DevicePanel.tsx";
import { TeamPanel, TeamProvider } from "../teams/TeamPanel.tsx";
import "./workspace.css";

type Access = ReturnType<typeof createWorkspaceAccess>;
type WorkspaceData = Awaited<ReturnType<Access["open"]>>;
type WorkspaceState =
  | { kind: "loading" | "ended" | "unavailable" }
  | { kind: "ready"; data: WorkspaceData };

function ReadyWorkspace({ data, onRetry }: { data: WorkspaceData; onRetry: () => void }) {
  const { session, devices, teams } = data;
  const id = useId();
  const deviceTarget = `${id}-devices`;
  const teamTarget = `${id}-teams`;

  return (
    <div className="org-workspace__shell">
      <header className="org-workspace__header">
        <div className="org-workspace__heading">
          <div className="org-workspace__brand">
            <strong>Rete</strong>
            <span className="org-workspace__marker">로컬 테스트</span>
          </div>
          <h1>조직 관리</h1>
          <p>{session.organization.label}</p>
        </div>
        <div className="org-workspace__identity">
          <strong>{session.principal.label}</strong>
          <span>조직 관리자</span>
        </div>
      </header>
      <nav className="org-workspace__jumps" aria-label="업무 바로가기">
        <a href={`#${deviceTarget}`}>담당 기기</a>
        <a href={`#${teamTarget}`}>팀 구성원</a>
      </nav>
      <div className="org-workspace__panels">
        <div id={deviceTarget} tabIndex={-1}>
          <DeviceProvider transport={devices}>
            <DevicePanel session={session} />
          </DeviceProvider>
        </div>
        <div id={teamTarget} tabIndex={-1}>
          <TeamProvider transport={teams}>
            <TeamPanel session={session} />
          </TeamProvider>
        </div>
      </div>
      <details className="org-workspace__session">
        <summary>현재 세션과 관리 범위</summary>
        <OrganizationView organization={{ kind: "ready", data: session, refreshing: false }} onRetry={onRetry} />
      </details>
    </div>
  );
}

export function OrganizationWorkspace() {
  const [state, setState] = useState<WorkspaceState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  useLayoutEffect(() => {
    let mounted = true;
    let access: Access | undefined;
    let timer: number | undefined;

    function checkExpiry() {
      window.clearTimeout(timer);
      const remaining = access?.checkExpiry();
      if (remaining !== undefined && remaining > 0 && Number.isFinite(remaining)) {
        timer = window.setTimeout(checkExpiry, remaining);
      }
    }

    async function open() {
      try {
        access = createWorkspaceAccess(createTeamTransport(), createDeviceTransport(), () => {
          window.clearTimeout(timer);
          if (mounted) setState({ kind: "ended" });
        });
        const data = await access.open();
        if (mounted && access.checkExpiry() > 0) {
          setState({ kind: "ready", data });
          checkExpiry();
        }
      } catch (error) {
        if (!mounted) return;
        access?.close();
        setState(current => current.kind === "ended" || endsWorkspace(error)
          ? { kind: "ended" } : { kind: "unavailable" });
      }
    }

    void open();
    window.addEventListener("focus", checkExpiry);
    document.addEventListener("visibilitychange", checkExpiry);
    return () => {
      mounted = false;
      window.clearTimeout(timer);
      window.removeEventListener("focus", checkExpiry);
      document.removeEventListener("visibilitychange", checkExpiry);
      access?.close();
    };
  }, [attempt]);

  function retry() {
    setState({ kind: "loading" });
    setAttempt(value => value + 1);
  }

  return (
    <main className="rete-ms org-workspace" data-testid={state.kind === "ready" ? "workspace-ready" : undefined}>
      {state.kind === "ready" ? (
        <ReadyWorkspace data={state.data} onRetry={retry} />
      ) : state.kind === "ended" ? (
        <div className="org-view">
          <section className="org-state org-state--error" data-testid="workspace-ended" role="alert">
            <h1 className="org-state__title">다시 로그인하세요</h1>
            <p className="org-state__desc">조직 관리 세션이 종료되었습니다.</p>
          </section>
        </div>
      ) : (
        <OrganizationView organization={state.kind === "loading" ? { kind: "loading" } : {
          kind: "error", error: { status: 503, code: "unavailable" },
        }} onRetry={retry} />
      )}
    </main>
  );
}
