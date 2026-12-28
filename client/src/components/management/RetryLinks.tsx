import type { BatchHistoryItem, BatchWatchPage } from "./contracts.ts";
import { retryLinksLabel } from "./retryLinksLabel.ts";
import { watchTime } from "./WatchAttempts.tsx";
import "./retryLinks.css";

export type RetryLinkDirection = "parent" | "child";

export function RetryLinks({ links, onOpen }: {
  readonly links: NonNullable<BatchWatchPage["links"]>;
  readonly onOpen: (item: BatchHistoryItem, direction: RetryLinkDirection) => void;
}) {
  function link(item: BatchHistoryItem, direction: RetryLinkDirection) {
    return <button type="button" data-testid={`batch-links-${direction}`} onClick={() => onOpen(item, direction)}>
      <code>{item.operationId}</code>{" · "}{item.targetCount}대{" · "}{watchTime(item.startedAt)}
    </button>;
  }

  return <section className="rm-retry-links" data-testid="batch-links" aria-label="재확인 이력">
    <h3>직전 원작업</h3>
    {links.parent ? link(links.parent, "parent") : <p>직전 원작업이 없습니다.</p>}
    <h3>{retryLinksLabel(links.children.length)}</h3>
    {links.children.length > 0 ? <ul>
      {links.children.map(item => <li key={item.operationId}>{link(item, "child")}</li>)}
    </ul> : <p>후속 재확인 작업이 없습니다.</p>}
  </section>;
}
