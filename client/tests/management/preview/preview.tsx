import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ManagementShell } from "../../../src/components/management/ManagementShell.tsx";
import type {
  InventoryOperation, InventoryScenario, SessionScenario,
} from "../../../src/components/management/contracts.ts";
import { createInventory } from "../fixtures.ts";

const sessions: Readonly<Record<SessionScenario, string>> = {
  anonymous: "로그아웃 상태",
  unaffiliated: "미소속 계정",
  viewer: "클라이언트 조회자",
  admin: "조직 관리자",
};

function Preview() {
  const [inventory] = useState(() => createInventory());
  const [scenario, setScenario] = useState<InventoryScenario>({
    session: "admin",
    scope: "primary",
    scopeRevision: "1",
    outage: false,
    fail: null,
    delayMs: 0,
  });
  const changeIdentity = (patch: Partial<Pick<InventoryScenario, "session" | "scope">>) => {
    setScenario(current => ({
      ...current, ...patch, scopeRevision: String(Number(current.scopeRevision) + 1),
    }));
  };

  return (
    <ManagementShell inventory={inventory} scenario={scenario}
      onSignIn={() => changeIdentity({ session: "admin" })}
      onLogout={() => changeIdentity({ session: "anonymous" })}
      scenarioControls={
        <div>
          <label>계정
            <select data-testid="session" value={scenario.session}
              onChange={event => changeIdentity({ session: event.currentTarget.value as SessionScenario })}>
              {(Object.keys(sessions) as SessionScenario[]).map(value =>
                <option key={value} value={value}>{sessions[value]}</option>)}
            </select>
          </label>
          <label>조회 범위
            <select data-testid="scope" value={scenario.scope}
              onChange={event => changeIdentity({ scope: event.currentTarget.value as InventoryScenario["scope"] })}>
              <option value="primary">기본 범위</option>
              <option value="alternate">변경된 범위</option>
            </select>
          </label>
          <label><input type="checkbox" data-testid="outage" checked={scenario.outage}
            onChange={event => setScenario({ ...scenario, outage: event.currentTarget.checked })} />수집 장애</label>
          <label>조회 실패
            <select data-testid="fail" value={scenario.fail ?? ""}
              onChange={event => setScenario({ ...scenario,
                fail: (event.currentTarget.value || null) as InventoryOperation | null })}>
              <option value="">없음</option>
              <option value="me">세션 조회</option>
              <option value="clients">목록 조회</option>
              <option value="detail">상세 조회</option>
            </select>
          </label>
          <label><input type="checkbox" data-testid="delay" checked={scenario.delayMs > 0}
            onChange={event => setScenario({ ...scenario, delayMs: event.currentTarget.checked ? 1_200 : 0 })} />응답 지연</label>
        </div>
      }
    />
  );
}

const container = document.getElementById("rete-management-preview");
if (!container) throw new Error("시험 화면을 표시할 요소를 찾을 수 없습니다.");
createRoot(container).render(<Preview />);
