import { useLayoutEffect, useState } from "react";
import { createDeviceTransport } from "../../../../management/scopedDevices/transport.ts";
import { createWorkspaceAccess } from "../../../../management/workspace/access.ts";
import { loadWorkspaceDuty, type WorkspaceDuty } from "../../../../management/workspace/synthetic-duties.ts";
import { endsWorkspace } from "../../../../management/workspace/model.ts";
import { createTeamTransport } from "../../../../management/workspace/teamTransport.ts";
import { OrganizationView } from "../OrganizationView.tsx";
import { WorkspacePanels } from "./WorkspacePanels.tsx";
import { useWorkspaceAuth } from "./useWorkspaceSession.ts";
import { WorkspaceLogin } from "./WorkspaceLogin.tsx";
import "./workspace.css";

type Access = ReturnType<typeof createWorkspaceAccess>;
type WorkspaceData = Awaited<ReturnType<Access["open"]>>;
type WorkspaceState =
  | { kind: "loading" | "ended" | "unavailable" }
  | { kind: "ready"; data: WorkspaceData };

function LogoutButton({ onLogout }: { onLogout: () => void }) {
  return (
    <button type="button" className="org-workspace__logout" data-testid="workspace-logout" onClick={onLogout}>
      로그아웃
    </button>
  );
}

const dutyLabels = {
  admin: "조직 관리자",
  roster: "부서 관리자",
  devices: "기기 조회 담당자",
} satisfies Record<WorkspaceDuty["duty"], string>;

function ReadyWorkspace({ data, onRetry, onLogout }: {
  data: WorkspaceData; onRetry: () => void; onLogout: () => void;
}) {
  const { session, duty } = data;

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
          <span>{dutyLabels[duty]}</span>
          <LogoutButton onLogout={onLogout} />
        </div>
      </header>
      <WorkspacePanels data={data} />
      {duty === "admin" && (
        <details className="org-workspace__session">
          <summary>현재 세션과 관리 범위</summary>
          <OrganizationView organization={{ kind: "ready", data: session, refreshing: false }} onRetry={onRetry} />
        </details>
      )}
    </div>
  );
}

function AuthenticatedWorkspace({ revision, onLogout, onEnded }: {
  revision: string; onLogout: () => void; onEnded: () => void;
}) {
  const [state, setState] = useState<WorkspaceState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  useLayoutEffect(() => {
    if (state.kind === "ended") onEnded();
  }, [state.kind, onEnded]);

  useLayoutEffect(() => {
    const controller = new AbortController();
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
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
        const duty = await loadWorkspaceDuty(revision, signal);
        if (!mounted) return;
        signal.throwIfAborted();
        if (duty.scopeRevision !== revision) throw { status: 409 };
        access = createWorkspaceAccess(createTeamTransport(), createDeviceTransport(), () => {
          window.clearTimeout(timer);
          if (mounted) setState({ kind: "ended" });
        }, duty, checkExpiry);
        const data = await access.open();
        if (!mounted) return;
        if (data.duty !== duty.duty || data.session.scopeRevision !== duty.scopeRevision ||
            data.session.organization.id !== duty.organizationId || data.session.principal.id !== duty.principalId) {
          access.end();
          return;
        }
        if (access.checkExpiry() > 0) {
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

    // StrictMode replays layout effects before this microtask runs.
    queueMicrotask(() => { if (mounted) void open(); });
    window.addEventListener("focus", checkExpiry);
    document.addEventListener("visibilitychange", checkExpiry);
    return () => {
      mounted = false;
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener("focus", checkExpiry);
      document.removeEventListener("visibilitychange", checkExpiry);
      access?.close();
    };
  }, [attempt, revision]);

  function retry() {
    setState({ kind: "loading" });
    setAttempt(value => value + 1);
  }

  return (
    <main className="rete-ms org-workspace" data-testid={state.kind === "ready" ? "workspace-ready" : undefined}
      data-duty={state.kind === "ready" ? state.data.duty : undefined}>
      {state.kind === "ready" ? (
        <ReadyWorkspace data={state.data} onRetry={retry} onLogout={onLogout} />
      ) : (
        <>
          <div className="org-workspace__shell"><LogoutButton onLogout={onLogout} /></div>
          {state.kind === "ended" ? (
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
        </>
      )}
    </main>
  );
}

export function OrganizationWorkspace() {
  const { auth, run, onEnded } = useWorkspaceAuth();
  if (auth.kind === "authenticated") {
    return (
      <AuthenticatedWorkspace key={auth.revision} revision={auth.revision} onEnded={onEnded}
        onLogout={() => void run({ action: "logout", revision: auth.revision })} />
    );
  }

  const request = auth.kind === "signed-out" ? { action: "login" } as const : auth.request;
  return (
    <WorkspaceLogin action={request.action} pending={auth.kind === "pending"} failed={auth.kind === "error"}
      onAction={() => void run(request)} />
  );
}
