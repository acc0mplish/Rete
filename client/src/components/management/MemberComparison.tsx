import { useId, useState } from "react";
import type { MemberScopeItem } from "./contracts.ts";
import { compareMemberSites } from "./memberComparison.ts";

interface MemberComparisonProps {
  readonly items: readonly MemberScopeItem[];
  readonly sites: ReadonlyMap<string, string>;
}

const INLINE_LIMIT = 10;
const ROLE_LABELS = { admin: "조직 관리자", viewer: "기기 조회자" } as const;
const GROUPS = [
  ["common", "공통 열람"],
  ["leftOnly", "첫 번째 구성원만 열람"],
  ["rightOnly", "두 번째 구성원만 열람"],
] as const;

export function MemberComparison({ items, sites }: MemberComparisonProps) {
  const headingId = useId();
  const [leftId, setLeftId] = useState("");
  const [rightId, setRightId] = useState("");
  const left = leftId ? items.find(item => item.id === leftId) : undefined;
  const right = rightId ? items.find(item => item.id === rightId) : undefined;
  const result = left && right && left.id !== right.id ? compareMemberSites(left, right, sites) : null;

  function options(otherId: string) {
    return <>
      <option value="">구성원 선택</option>
      {items.map(({ id, label, role }) => (
        <option key={id} value={id} disabled={id === otherId}>{label} ({id}) · {ROLE_LABELS[role]}</option>
      ))}
    </>;
  }

  function siteList(ids: readonly string[]) {
    return <ul>{ids.map(id => <li key={id}><bdi>{sites.get(id)}</bdi> (<bdi>{id}</bdi>)</li>)}</ul>;
  }

  return (
    <section className="member-comparison" data-testid="member-comparison" aria-labelledby={headingId}>
      <h3 id={headingId}>사업장 열람 범위 비교</h3>
      <p>현재 페이지의 구성원 두 명을 선택하세요. 사업장 필터를 적용해도 각 구성원의 전체 배정 범위를 비교합니다.</p>
      <p>이 비교는 원격 제어 권한을 나타내지 않습니다.</p>
      <label>
        첫 번째 구성원
        <select data-testid="member-compare-left" value={leftId} onChange={event => {
          const id = event.currentTarget.value;
          if (id !== rightId || id === "") setLeftId(id);
        }}>
          {options(rightId)}
        </select>
      </label>
      <label>
        두 번째 구성원
        <select data-testid="member-compare-right" value={rightId} onChange={event => {
          const id = event.currentTarget.value;
          if (id !== leftId || id === "") setRightId(id);
        }}>
          {options(leftId)}
        </select>
      </label>
      <button className="org-button" type="button" data-testid="member-compare-reset"
        disabled={!leftId && !rightId} onClick={() => {
          setLeftId("");
          setRightId("");
        }}>
        비교 초기화
      </button>
      {left && right && !result && <p role="status">선택한 구성원의 사업장 열람 범위를 비교할 수 없습니다.</p>}
      {result && <div key={JSON.stringify([leftId, rightId])}>
        {GROUPS.map(([group, title]) => {
          const ids = result[group];
          return (
            <section key={group} data-testid={`member-compare-${group}`}>
              <h4>{title} · {ids.length}곳</h4>
              {ids.length > 0 && siteList(ids.slice(0, INLINE_LIMIT))}
              {ids.length > INLINE_LIMIT && <details>
                <summary>{title} 더 보기 ({ids.length - INLINE_LIMIT}곳)</summary>
                {siteList(ids.slice(INLINE_LIMIT))}
              </details>}
            </section>
          );
        })}
      </div>}
    </section>
  );
}
