import { watermarkStatusText, type WatermarkLanguage, type WatermarkStatusCode } from "../lib/session-watermark";

export function WatermarkStatus({ status, language }: {
  status: WatermarkStatusCode;
  language: WatermarkLanguage;
}) {
  const text = watermarkStatusText(status, language);
  return (
    <div role="status" lang={language}>
      <p>{text.message}</p>
      {text.refusal && <p>{text.refusal}</p>}
    </div>
  );
}
