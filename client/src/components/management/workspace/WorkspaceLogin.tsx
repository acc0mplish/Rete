import { useId } from "react";
import "./login.css";

type Props = {
  action: "current" | "login" | "logout";
  pending: boolean;
  failed: boolean;
  onAction: () => void;
};

const actionLabels = {
  current: { pending: "세션 확인 중", ready: "세션 다시 확인" },
  login: { pending: "로그인 중", ready: "테스트 계정으로 로그인" },
  logout: { pending: "로그아웃 중", ready: "로그아웃 다시 시도" },
};

export function WorkspaceLogin({ action, pending, failed, onAction }: Props) {
  const titleId = useId();
  const descriptionId = useId();
  const label = pending ? actionLabels[action].pending : actionLabels[action].ready;

  return (
    <main className="rete-ms org-workspace">
      <section className="org-login" data-testid="workspace-signin" aria-labelledby={titleId}
        aria-describedby={descriptionId}>
        <div className="org-login__panel">
          <header className="org-login__brand">
            <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor"
              strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
              <circle cx="6.5" cy="12" r="2.25" />
              <circle cx="17.5" cy="6.5" r="2.25" />
              <circle cx="17.5" cy="17.5" r="2.25" />
              <path d="m8.6 11 6.8-3.5m-6.8 5.5 6.8 3.5" />
            </svg>
            <strong>Rete</strong>
            <span>로컬 테스트 전용</span>
          </header>
          <h1 id={titleId} className="org-login__title">조직 관리 로그인</h1>
          <p id={descriptionId} className="org-login__description">
            테스트 조직 관리자로 로그인해 담당 기기와 팀 구성원을 확인하세요.
          </p>
          {failed && (
            <p className="org-login__notice" data-testid="workspace-auth-error" role="alert">
              요청을 완료하지 못했습니다. 다시 시도해 주세요.
            </p>
          )}
          <button type="button" className="org-login__action"
            data-testid={`workspace-${action}`}
            onClick={onAction} disabled={pending}>
            {label}
          </button>
        </div>
      </section>
    </main>
  );
}
