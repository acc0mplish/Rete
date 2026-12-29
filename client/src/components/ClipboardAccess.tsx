import { useSyncExternalStore } from "react";
import { clipboardDecision, clipboardDirections, type ClipboardType } from "../lib/clipboard-access.ts";
import type { ClipboardTransfer } from "../lib/clipboard-transfer.ts";
import "./clipboardAccess.css";

const copy = {
  en: {
    title: "Clipboard access", type: "Type",
    text: "Text", image: "Image", file: "Files",
    "to-host": "To host", "to-controller": "To controller",
    unavailable: "Unavailable", denied: "Blocked",
    "text-sync": "Text sync", "send-text": "Send text", "receive-text": "Receive text",
    "paste-files": "Paste to offer", "download-files": "Download manually",
    "share-files": "Share files", "save-files": "Save from notification",
  },
  ko: {
    title: "클립보드 접근", type: "유형",
    text: "텍스트", image: "이미지", file: "파일",
    "to-host": "호스트로", "to-controller": "제어 기기로",
    unavailable: "사용 불가", denied: "차단됨",
    "text-sync": "텍스트 동기화", "send-text": "텍스트 보내기", "receive-text": "텍스트 받기",
    "paste-files": "붙여넣어 제공", "download-files": "직접 다운로드",
    "share-files": "파일 공유", "save-files": "알림에서 저장",
  },
} as const;

const emptySnapshot = () => undefined;
const emptySubscribe = () => () => {};

export type ClipboardAccessProps = Readonly<{
  transfer?: ClipboardTransfer;
  lang?: keyof typeof copy;
}>;

export default function ClipboardAccess({
  types, transfer, lang = "en",
}: ClipboardAccessProps & { types: readonly ClipboardType[] }) {
  const state = useSyncExternalStore(
    transfer?.subscribe ?? emptySubscribe, transfer?.getSnapshot ?? emptySnapshot, emptySnapshot,
  );
  const labels = copy[lang];
  return (
    <table className="clipboard-access" data-testid={`clipboard-access-${types[0]}`} lang={lang}>
      <caption>{labels.title}</caption>
      <thead><tr>
        <th scope="col">{labels.type}</th>
        {clipboardDirections.map((direction) => <th key={direction} scope="col">{labels[direction]}</th>)}
      </tr></thead>
      <tbody>
        {types.map((type) => <tr key={type}>
          <th scope="row">{labels[type]}</th>
          {clipboardDirections.map((direction) => {
            const decision = clipboardDecision(state, type, direction);
            return <td key={direction} data-testid={`clipboard-${type}-${direction}`}
              data-status={decision.status}>
              {labels[decision.status === "allowed" ? decision.method : decision.status]}
            </td>;
          })}
        </tr>)}
      </tbody>
    </table>
  );
}
