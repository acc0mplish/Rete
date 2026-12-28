import type { MemberScopePage } from "./contracts";
import "./shareReaders.css";

export function ShareReaderList({ page, number }: { page: MemberScopePage; number: number }) {
  const viewers = page.items.filter(item => item.role === "viewer");
  const coverage = page.grant ? page.coverage : undefined;

  return (
    <div className="rete-share-reader-list">
      <p>선택한 팀 소속이며 이 기기의 사업장을 조회할 수 있는 구성원 범위입니다. 조직 관리자는 제외됩니다.</p>
      <p>팀 공유와 구성원 조회 시점이 다릅니다. 현재 공유 효력, 사용 이력, 접속 권한의 증거로 사용할 수 없습니다.</p>
      {coverage && (
        <div className="rete-share-reader-row" data-testid="share-readers-coverage">
          <p>팀 조회자 전체 {coverage.total}명 · 해당 사업장 {page.counts.viewer}명 · 다른 사업장만 {coverage.otherSites}명 · 사업장 미배정 {coverage.unassigned}명</p>
          <p>조직 관리자는 집계에서 제외됩니다. 팀 가입만으로는 이 사업장을 조회할 수 없습니다.</p>
        </div>
      )}
      <div role="status">
        <p>조회자 {page.counts.viewer}명 · {number}페이지</p>
        {page.counts.viewer === 0 && <p>조건에 맞는 조회자가 없습니다.</p>}
      </div>
      {viewers.length > 0 && (
        <div className="rete-share-reader-rows" role="list" aria-label="팀 소속 기기 조회자">
          {viewers.map(item => (
            <div className="rete-share-reader-row" role="listitem" key={item.id} data-testid="share-reader-row">
              <bdi>{item.label}</bdi>
              <bdi>{item.id}</bdi>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
