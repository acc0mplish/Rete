import { useId } from "react";
import { virtualRestoreMessage, type VirtualRestoreReason } from "../lib/virtual-restore";

const layoutConflictMessage = {
  en: "The reported display layout changed, so the saved layout was not applied automatically. Review the current screens before applying a layout manually.",
  ko: "보고된 화면 배치가 변경되어 저장된 배치를 자동으로 적용하지 않았습니다. 수동으로 적용하기 전에 현재 화면 구성을 확인하세요.",
};

const copy = {
  ko: {
    apply: {
      title: "가상 디스플레이 레이아웃 적용",
      warning: "적용하면 호스트의 디스플레이 레이아웃이 교체될 수 있습니다.",
      confirm: "레이아웃 적용",
    },
    clear: {
      title: "가상 디스플레이 레이아웃 지우기",
      warning: "지우면 호스트의 디스플레이 레이아웃이 삭제될 수 있습니다.",
      confirm: "레이아웃 지우기",
    },
    verify: "계속하기 전에 호스트의 로컬 사용자가 현재 사용 중인 레이아웃을 확인하세요.",
    cancel: "취소",
  },
  en: {
    apply: {
      title: "Apply virtual display layout",
      warning: "Applying this layout could replace the host's display layout.",
      confirm: "Apply layout",
    },
    clear: {
      title: "Clear virtual display layout",
      warning: "Clearing this layout could remove the host's display layout.",
      confirm: "Clear layout",
    },
    verify: "Before continuing, verify the layout currently in use by the host's local user.",
    cancel: "Cancel",
  },
};

export function VirtualLayoutReview({ lang, action, onConfirm, onCancel }: {
  lang: "ko" | "en";
  action: "apply" | "clear";
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const id = useId();
  const labels = copy[lang];
  const review = labels[action];
  const descriptionId = `${id}-description`;

  return (
    <div
      className="field"
      lang={lang}
      role="group"
      aria-labelledby={`${id}-title`}
      aria-describedby={descriptionId}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <strong id={`${id}-title`}>{review.title}</strong>
      <div id={descriptionId} className="field-hint">
        {review.warning} {labels.verify}
      </div>
      <div className="dialog-actions">
        <button type="button" className="ghost-btn" data-testid="virtual-layout-cancel" autoFocus onClick={onCancel}>
          {labels.cancel}
        </button>
        <button
          type="button"
          className={action === "clear" ? "danger-btn" : "primary-btn"}
          data-testid="virtual-layout-confirm"
          onClick={onConfirm}
        >
          {review.confirm}
        </button>
      </div>
    </div>
  );
}

export function VirtualLayoutReviewStatus({ lang, conflict, restoreReason }: {
  lang: "ko" | "en";
  conflict: boolean;
  restoreReason?: VirtualRestoreReason;
}) {
  return <>
    {conflict && (
      <div className="field-hint" role="status" data-testid="virtual-layout-conflict">
        {layoutConflictMessage[lang]}
      </div>
    )}
    {restoreReason && (
      <div className="field-hint" role="status" data-testid="virtual-restore-reason" lang={lang}>
        {virtualRestoreMessage(restoreReason, lang)}
      </div>
    )}
  </>;
}
