import { useCallback, useId, useSyncExternalStore } from "react";
import { useStore } from "../lib/store";
import { getLang, useT } from "../lib/i18n";
import { savedDeviceModes, type SavedDeviceBlock, type SavedDeviceMode } from "../lib/saved-device-actions";
import { IconAppWindow, IconExtension, IconEye, IconMonitor, IconTerminal } from "./Icons";
import "./savedDeviceActions.css";

const buttons = {
  desktop: ["connect.desktop", IconMonitor],
  viewOnly: ["connect.viewOnly", IconEye],
  extension: ["connect.extension", IconExtension],
  application: ["connect.application", IconAppWindow],
  terminal: ["connect.openTerminal", IconTerminal],
} as const;

const reasons = {
  en: {
    stale: "The saved device or relay changed. Select the device again.",
    relay: "Wait for the relay to connect.",
    busy: "A connection is already in progress.",
    modePending: "Wait for the current tab’s control mode change to finish.",
    unsupported: "This action is unavailable for this device or client.",
    quality: "No compatible connection quality is available.",
    pairing: "Enter a valid pairing code in the connection form.",
    resolution: "Choose a valid resolution in the display extension settings.",
    capacity: "Close a connection tab to make room.",
  },
  ko: {
    stale: "저장 기기 또는 중계가 변경되었습니다. 기기를 다시 선택하세요.",
    relay: "중계가 연결될 때까지 기다리세요.",
    busy: "이미 연결 중입니다.",
    modePending: "현재 탭의 제어 모드 전환이 끝날 때까지 기다리세요.",
    unsupported: "이 기기 또는 클라이언트에서 사용할 수 없는 작업입니다.",
    quality: "호환되는 연결 품질이 없습니다.",
    pairing: "연결 양식에 유효한 페어링 코드를 입력하세요.",
    resolution: "디스플레이 확장 설정에서 유효한 해상도를 선택하세요.",
    capacity: "연결 탭을 닫아 자리를 확보하세요.",
  },
} satisfies Record<"en" | "ko", Record<SavedDeviceBlock, string>>;

export const savedDeviceReason = (reason: SavedDeviceBlock) => reasons[getLang()][reason];

export function SavedDeviceActions({ block, onOpen }: {
  block: (mode: SavedDeviceMode) => SavedDeviceBlock | undefined;
  onOpen: (mode: SavedDeviceMode) => void;
}) {
  const t = useT();
  const id = useId();
  // DeviceItem observes only desktop mode. View-only replies mutate the session in place.
  const sessions = useStore((state) => state.sessions);
  const subscribe = useCallback((notify: () => void) => {
    const cleanup = sessions.flatMap((s) => s.kind === "desktop" ? [s.subscribe(notify)] : []);
    return () => { for (const off of cleanup) off(); };
  }, [sessions]);
  const getViewOnlyBlock = () => block("viewOnly");
  useSyncExternalStore(subscribe, getViewOnlyBlock, getViewOnlyBlock);
  return (
    <div className="device-modes saved-device-modes" role="group" aria-label={t("connect.mode")}>
      {savedDeviceModes.map((mode) => {
        const [label, Icon] = buttons[mode];
        const reason = block(mode);
        const description = `${id}-${mode}`;
        return (
          <div key={mode}>
            <button type="button" disabled={!!reason} aria-describedby={reason ? description : undefined}
              onClick={() => onOpen(mode)}>
              <Icon size={17} />{t(label)}
            </button>
            {reason && <p className="field-hint" id={description}>{savedDeviceReason(reason)}</p>}
          </div>
        );
      })}
    </div>
  );
}
