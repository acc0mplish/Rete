import { useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  currentSoftwareDetail, softwareQuery, type SoftwareDetail, type SoftwareInventoryReader, type SoftwareRow,
} from "../../../management/softwareInventory.ts";
import "./softwareInventory.css";

const copy = {
  ko: {
    title: "소프트웨어 자산 조회", product: "제품 ID", version: "버전", search: "조회", detail: "기기 상세",
    reported: "보고됨", unreported: "미보고", rejected: "보고 거절",
    unknown: "보고 근거가 없으면 설치 여부를 확인할 수 없습니다.",
    invalid: "테스트 제품 ID와 숫자 버전을 함께 입력하세요.",
    loading: "조회 중입니다.", failed: "조회할 수 없습니다. 다시 시도하세요.", empty: "조회 결과가 없습니다.",
    os: "운영체제", arch: "아키텍처", memory: "메모리 구간", observed: "관측 시각", generation: "등록 세대",
    unreportedNote: "수집 전이거나 아직 보고가 도착하지 않아 설치 여부를 확인할 수 없습니다.",
    rejectedNote: "보고가 거절되어 사용할 수 있는 설치 근거가 없습니다.",
  },
  en: {
    title: "Software inventory", product: "Product ID", version: "Version", search: "Search", detail: "Device details",
    reported: "Reported", unreported: "Unreported", rejected: "Report rejected",
    unknown: "Installation status is unknown without report evidence.",
    invalid: "Enter both a test product ID and a numeric version.",
    loading: "Loading inventory.", failed: "Inventory unavailable. Try again.", empty: "No results.",
    os: "Operating system", arch: "Architecture", memory: "Memory band", observed: "Observed at",
    generation: "Enrollment generation",
    unreportedNote: "Not yet collected or no report has arrived, so installation cannot be confirmed.",
    rejectedNote: "The report was rejected, so there is no usable installation evidence.",
  },
};

const memoryLabels = {
  "under-4-gib": "< 4 GiB", "4-to-8-gib": "4–<8 GiB", "8-to-16-gib": "8–<16 GiB",
  "16-to-32-gib": "16–<32 GiB", "32-plus-gib": "≥ 32 GiB",
};

type Props = {
  locale: keyof typeof copy;
  scopeKey: string;
  scopeRevision: number;
  reader: SoftwareInventoryReader;
  renderRejected?: (deviceId: string) => ReactNode;
  renderSnapshot?: (snapshot: NonNullable<SoftwareDetail["snapshot"]>) => ReactNode;
};

export function SoftwareInventory(props: Props) {
  return <InventoryPanel key={JSON.stringify([props.scopeKey, props.scopeRevision])} {...props} />;
}

function InventoryPanel({ locale, scopeRevision, reader, renderSnapshot, renderRejected }: Props) {
  const labels = copy[locale];
  const heading = useId();
  const help = useId();
  const [product, setProduct] = useState("");
  const [version, setVersion] = useState("");
  const [items, setItems] = useState<SoftwareRow[] | null>(null);
  const [detail, setDetail] = useState<SoftwareDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<"invalid" | "failed" | null>(null);
  const current = useRef<AbortController | null>(null);
  const activeReader = useRef(reader);

  useLayoutEffect(() => () => current.current?.abort(), []);

  function clear() {
    current.current?.abort();
    current.current = null;
    setItems(null);
    setDetail(null);
    setLoading(false);
    setError(null);
  }

  useLayoutEffect(() => {
    if (activeReader.current === reader) return;
    activeReader.current = reader;
    current.current?.abort();
    current.current = null;
    setProduct("");
    setVersion("");
    setItems(null);
    setDetail(null);
    setLoading(false);
    setError(null);
  }, [reader]);

  async function request(operation: (signal: AbortSignal) => Promise<() => void>) {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setLoading(true);
    setDetail(null);
    setError(null);
    try {
      const publish = await operation(controller.signal);
      if (!controller.signal.aborted) publish();
    } catch {
      if (!controller.signal.aborted) {
        setItems(null);
        setError("failed");
      }
    } finally {
      if (current.current === controller) {
        current.current = null;
        setLoading(false);
      }
    }
  }

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    clear();
    const query = softwareQuery(product, version);
    if (!query) {
      setError("invalid");
      return;
    }
    void request(async signal => {
      const response = await reader.list(query, signal);
      if (response.scopeRevision !== scopeRevision) throw new Error("scope-changed");
      return () => setItems(response.items);
    });
  }

  function select(deviceId: string) {
    void request(async signal => {
      const selected = currentSoftwareDetail(await reader.detail(deviceId, signal), scopeRevision, deviceId);
      if (!selected) throw new Error("detail-unavailable");
      return () => setDetail(selected);
    });
  }

  const snapshot = detail?.snapshot;
  const detailNote = detail?.status === "unreported" ? labels.unreportedNote
    : detail?.status === "rejected" ? labels.rejectedNote : null;
  return (
    <section className="software-inventory org-card" lang={locale} aria-labelledby={heading}>
      <h2 id={heading}>{labels.title}</h2>
      <p id={help}>{labels.unknown}</p>
      <form onSubmit={search} aria-describedby={help}>
        <label>{labels.product}
          <input value={product} maxLength={64} autoComplete="off" spellCheck={false}
            onChange={event => { clear(); setProduct(event.target.value); }} />
        </label>
        <label>{labels.version}
          <input value={version} maxLength={39} autoComplete="off" spellCheck={false}
            onChange={event => { clear(); setVersion(event.target.value); }} />
        </label>
        <button className="org-button" type="submit" data-testid="software-preview-search">{labels.search}</button>
      </form>
      {error && <p role="alert">{labels[error]}</p>}
      {items && items.length > 0 && (
        <ul>
          {items.map(row => (
            <li key={row.deviceId}>
              <button className="org-button" type="button" onClick={() => select(row.deviceId)}
                aria-label={`${labels.detail} ${row.deviceId}`}>{row.deviceId}</button>
              <span>{labels[row.status]}</span>
            </li>
          ))}
        </ul>
      )}
      <div role="status">
        {loading && <p>{labels.loading}</p>}
        {items?.length === 0 && <p>{labels.empty}</p>}
        {detail && <h3>{labels.detail} · {detail.deviceId} · {labels[detail.status]}</h3>}
        {detailNote && <p data-testid="software-detail-note">{detailNote}</p>}
        {snapshot && (
          <>
            <dl>
              <dt>{labels.os}</dt><dd>{snapshot.os}</dd>
              <dt>{labels.arch}</dt><dd>{snapshot.arch}</dd>
              <dt>{labels.memory}</dt><dd>{memoryLabels[snapshot.memoryBand]}</dd>
              <dt>{labels.generation}</dt><dd>{snapshot.generation}</dd>
              <dt>{labels.observed}</dt><dd>
                <time dateTime={new Date(snapshot.observedAt).toISOString()}>
                  {new Intl.DateTimeFormat(locale, {
                    dateStyle: "medium", timeStyle: "medium", timeZone: "UTC",
                  }).format(snapshot.observedAt)} UTC
                </time>
              </dd>
            </dl>
            {snapshot.software.length > 0 && (
              <ul aria-label={labels.product}>
                {snapshot.software.map(item => <li key={item.productId}>{item.productId} · {item.version}</li>)}
              </ul>
            )}
          </>
        )}
      </div>
      {detail?.status === "rejected" && renderRejected?.(detail.deviceId)}
      {snapshot && renderSnapshot?.(snapshot)}
    </section>
  );
}
