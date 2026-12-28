import type { RefObject } from "react";
import type { CollectionOutage, DeviceRecord, DeviceRow, FeatureId, PolicyReport } from "./contracts.ts";
import { detailGuidance, deviceGuidance } from "./device-guidance.ts";
import { POLICY_REPORT_LABELS } from "./filterLabels.ts";

export function DeviceNextStep({ row, outage, selectedFeature, selectedPolicy }: {
  readonly row: DeviceRow;
  readonly outage: CollectionOutage | null;
  readonly selectedFeature?: FeatureId | null;
  readonly selectedPolicy?: PolicyReport | null;
}) {
  const featureReport = selectedFeature != null && selectedFeature === row.featureReport?.id
    ? row.featureReport : undefined;
  const policyReport = selectedPolicy === row.policyReport ? row.policyReport : undefined;
  const { label } = deviceGuidance({ ...row, featureReport, policyReport }, outage);
  const [module, action] = policyReport?.split(":") ?? [];
  const policyLabel = policyReport && POLICY_REPORT_LABELS[policyReport];
  const legacyClipboard = module === "clipboard.text-image" &&
    (action === "allow" || action === "approval_required" || action === "deny" || action === "unknown");

  return (
    <>
      <span className="rm-list-secondary rm-list-next-step" data-testid="device-next-step">{label}</span>
      {policyLabel && (
        <span className="rm-list-secondary rm-list-policy-report" data-testid="device-policy-report">
          {legacyClipboard ? policyLabel.replace("클립보드 · ", "클립보드(텍스트·이미지) · ") : policyLabel}
        </span>
      )}
    </>
  );
}

type GuidanceTarget = {
  readonly heading: RefObject<HTMLHeadingElement | null>;
  readonly label: string;
};

export function DetailNextStep({ device, targets }: {
  readonly device: DeviceRecord;
  readonly targets: Readonly<Record<ReturnType<typeof detailGuidance>["area"], GuidanceTarget | null>>;
}) {
  const { area, label, detail } = detailGuidance(device);
  const target = targets[area];

  return (
    <div className="mgmt-detail__notice mgmt-detail__next-step" data-testid="detail-next-step">
      <strong>{label}</strong>
      <p>{detail}</p>
      {target && (
        <button type="button" className="mgmt-detail__next-step-button" onClick={() => target.heading.current?.focus()}>
          {target.label} 보기
        </button>
      )}
    </div>
  );
}
