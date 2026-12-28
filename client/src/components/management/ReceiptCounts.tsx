import type { ClientFilters, ClientPage, ManagementHomeProps } from "./contracts.ts";
import "./receiptCounts.css";

const numbers = new Intl.NumberFormat("ko-KR");
const categories = [
  { key: "waiting", label: "미수신 · 수락 중", mode: "accepting", buttonId: "receipt-waiting" },
  { key: "suspendedEmpty", label: "미수신 · 정지", mode: "suspended", buttonId: "receipt-suspended-empty" },
  { key: "received", label: "수신 이력 · 수락 중", mode: null },
  { key: "suspendedReceived", label: "수신 이력 · 정지", mode: null },
] as const;

export function ReceiptCounts({ data, filters, onFiltersChange }: {
  readonly data: ClientPage;
  readonly filters: ClientFilters;
  readonly onFiltersChange: ManagementHomeProps["onFiltersChange"];
}) {
  const counts = data.receiptCounts;
  if (!counts) return null;

  return (
    <details className="rm-receipt-counts" data-testid="receipt-counts">
      <summary>보고 수신 내역 · 미수신 <strong>{numbers.format(counts.waiting + counts.suspendedEmpty)}</strong>대</summary>
      <div className="rm-receipt-counts__body">
        <p>현재 조회 결과 전체 기준입니다. 수신 이력은 실시간 연결이나 정상 상태를 보장하지 않습니다.</p>
        <dl>
          {categories.map(category => {
            const { key, label, mode } = category;
            const count = counts[key];
            return (
              <div key={key}>
                <dt>{label}</dt>
                <dd>
                  <strong>{numbers.format(count)}</strong>대
                  {mode !== null && (
                    <button type="button" data-testid={category.buttonId}
                      disabled={count === 0 || (filters.versionSource === "unreported" && filters.reportMode === mode)}
                      onClick={() => onFiltersChange({ ...filters, versionSource: "unreported", reportMode: mode })}>
                      {label}만 보기
                    </button>
                  )}
                </dd>
              </div>
            );
          })}
        </dl>
      </div>
    </details>
  );
}
