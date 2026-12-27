import { useLayoutEffect, useRef, useState } from "react";
import { OS_LABELS } from "./contracts.ts";
import type { DeviceOs, DeviceRow, VersionState } from "./contracts.ts";
import "./selectedVersions.css";

type Counts = Record<VersionState | "unverified", number>;
const batchSize = 5;

export function SelectedVersions({ rows, configured }: {
  readonly rows: readonly DeviceRow[];
  readonly configured: boolean;
}) {
  const [page, setPage] = useState({ rows, visible: batchSize });
  const visible = page.rows === rows ? page.visible : batchSize;
  if (page.rows !== rows) setPage({ rows, visible });

  const list = useRef<HTMLUListElement>(null);
  const nextFocus = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (nextFocus.current === null) return;
    (list.current?.children.item(nextFocus.current) as HTMLLIElement | null)?.focus();
    nextFocus.current = null;
  }, [visible]);

  if (!configured || rows.length === 0) return null;

  const byOs = new Map<DeviceOs, Counts>();
  const belowTarget = rows.filter(row => row.versionTarget?.state === "below");
  let suspended = 0;
  for (const row of rows) {
    let counts = byOs.get(row.os);
    if (!counts) {
      counts = { met: 0, below: 0, unknown: 0, unconfigured: 0, unverified: 0 };
      byOs.set(row.os, counts);
    }
    counts[row.versionTarget?.state ?? "unverified"]++;
    if (row.reportSuspended) suspended++;
  }

  return (
    <details className="rm-selected-versions" data-testid="selected-versions">
      <summary>선택 당시 목표 버전 현황 · 전체 {rows.length}대</summary>
      <div className="rm-selected-versions-body">
        <p>목표 충족은 선택 당시 보고 버전과 목표를 비교한 결과입니다. 업데이트 성공 여부와 설치 후 재보고는 확인되지 않습니다.</p>
        <p>갱신된 값을 보려면 기기를 다시 선택해 주세요.</p>
        <p>참고 · 보고 정지 {suspended}대</p>
        <ul>
          {(Object.keys(OS_LABELS) as DeviceOs[]).map(os => {
            const counts = byOs.get(os);
            if (!counts) return null;
            return (
              <li key={os} data-testid="selected-version-os">
                <strong>{OS_LABELS[os]}</strong>
                <dl>
                  <dt>목표 충족</dt><dd>{counts.met}대</dd>
                  <dt>목표 미달</dt><dd>{counts.below}대</dd>
                  <dt>미보고</dt><dd>{counts.unknown}대</dd>
                  <dt>목표 미설정</dt><dd>{counts.unconfigured}대</dd>
                  <dt>미확인</dt><dd>{counts.unverified}대</dd>
                </dl>
              </li>
            );
          })}
        </ul>
        <h3>목표 미달 기기 {belowTarget.length}대</h3>
        {belowTarget.length > 0 && (
          <ul ref={list} role="list" className="rm-below-target-devices">
            {belowTarget.slice(0, visible).map(row => (
              <li key={row.id} data-testid="below-target-device" tabIndex={-1}>
                <strong>{row.alias || row.name}</strong>
                <dl>
                  <dt>기기 ID</dt><dd>{row.id}</dd>
                  <dt>사업장</dt><dd>{row.site.label} ({row.site.id})</dd>
                  <dt>보고 버전</dt><dd>{row.version || "미보고"}</dd>
                  <dt>목표 버전</dt><dd>{row.versionTarget?.target ?? "미확인"}</dd>
                  <dt>보고 정지</dt><dd>{row.reportSuspended === true ? "정지" : "미확인"}</dd>
                </dl>
              </li>
            ))}
          </ul>
        )}
        {visible < belowTarget.length && (
          <button type="button" className="rm-selected-versions-more" onClick={() => {
            nextFocus.current = visible;
            setPage({ rows, visible: visible + batchSize });
          }}>목표 미달 기기 더 보기</button>
        )}
      </div>
    </details>
  );
}
