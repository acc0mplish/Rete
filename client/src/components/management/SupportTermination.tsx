import { useId, type ReactNode } from "react";
import {
  describeTermination, terminationCopy, type SupportTerminationRow,
} from "../../../management/supportTermination.ts";
import "./klic.css";
import "./supportTermination.css";

export function SupportTermination({ rows, language, renderAction }: {
  rows: readonly SupportTerminationRow[] | null;
  language: keyof typeof terminationCopy;
  renderAction?: (row: SupportTerminationRow) => ReactNode;
}) {
  const heading = useId();
  const labels = terminationCopy[language];
  if (rows === null) return null;

  return <section className="mgmt-support-termination" lang={language} aria-labelledby={heading}
    data-testid="support-termination">
    <h3 id={heading}>{labels.title}</h3>
    {rows.length === 0 ? <p>{labels.empty}</p> : <ul>
      {rows.map(row => {
        const view = describeTermination(row, language);
        return <li className="mgmt-support-termination__card" key={row.id} data-testid="termination-session">
          <h4>{row.id} · {row.siteId}</h4>
          <p>{view.transport} · <strong>{view.status}</strong></p>
          {view.cleanup && <>
            <p role="status">{view.reason} · {view.reconnect}</p>
            <dl>{view.cleanup.map(item => <div key={item.component}>
              <dt>{item.label}</dt><dd>{item.status}</dd>
            </div>)}</dl>
          </>}
          {renderAction?.(row)}
        </li>;
      })}
    </ul>}
  </section>;
}
