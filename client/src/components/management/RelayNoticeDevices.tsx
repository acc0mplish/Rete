import type { RelayNoticePage } from "./contracts.ts";

export const RELAY_NOTICE_PAGE_SIZE = 20;

const states = {
  failed: "최신 실패",
  confirming: "정상 확인 중",
  unknown: "미관측",
  outage: "수집 장애",
  suspended: "수신 정지",
};

const formatTime = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Seoul",
});

export function RelayNoticeTime({ value }: { value: string }) {
  return <time dateTime={value}>{formatTime.format(new Date(value))} KST</time>;
}

export function RelayNoticeDevices({ page, sites, busy, onPage }: {
  page: RelayNoticePage;
  sites: ReadonlyMap<string, string>;
  busy: boolean;
  onPage: (offset: number) => void;
}) {
  const end = page.offset + page.items.length;
  return <section aria-label="영향 기기">
    <ul className="relay-notice-devices">
      {page.items.map(device => <li key={device.id} className="relay-notice-device" data-testid="relay-notice-device">
        <dl>
          <div><dt>사업장</dt><dd>{sites.get(device.siteId)} ({device.siteId})</dd></div>
          <div><dt>기기 ID</dt><dd>{device.id}</dd></div>
          <div><dt>세대</dt><dd>{device.generation}</dd></div>
          <div><dt>상태</dt><dd>{states[device.state]}</dd></div>
          <div><dt>확인 여부</dt><dd>{device.acknowledged ? "확인됨" : "미확인"}</dd></div>
          <div><dt>실패 시각</dt><dd><RelayNoticeTime value={device.lastFailureAt} /></dd></div>
        </dl>
      </li>)}
    </ul>
    <div className="relay-notice-actions">
      <button type="button" className="org-button" data-testid="relay-notice-prev" disabled={busy || page.offset === 0}
        onClick={() => onPage(page.offset - RELAY_NOTICE_PAGE_SIZE)}>이전</button>
      <span>{page.offset + 1}–{end} / {page.affected}대</span>
      <button type="button" className="org-button" data-testid="relay-notice-next" disabled={busy || end >= page.affected}
        onClick={() => onPage(page.offset + RELAY_NOTICE_PAGE_SIZE)}>다음</button>
    </div>
  </section>;
}
