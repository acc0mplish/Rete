import { useId } from "react";
import {
  describeWatermarkStatus,
  type WatermarkLanguage,
  type WatermarkStatusCode,
} from "../lib/watermark-status";
import tokens from "./management/klic.css?inline";
import styles from "./watermarkStatus.css?inline";

export function WatermarkStatus({ status, language }: {
  status: WatermarkStatusCode;
  language: WatermarkLanguage;
}) {
  const id = useId();
  const text = describeWatermarkStatus(status, language);
  return (
    <section className="rete-ms watermark-status" lang={language} aria-labelledby={id}>
      <style>{tokens + styles}</style>
      <div className="watermark-status-panel" data-blocked={text.blocked}>
        <strong id={id}>{text.title}</strong>
        <div className="watermark-status-copy" role="status" lang={language} aria-atomic="true">
          <p>{text.message}</p>
          {text.refusal && <p>{text.refusal}</p>}
          {text.withheld && <p>{text.withheld}</p>}
        </div>
      </div>
    </section>
  );
}
