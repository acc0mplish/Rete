import { useLang, useT } from "../lib/i18n";
import { ConnectCard } from "./ConnectCard";
import { DeviceList } from "./DeviceList";
import { IconArrowRight } from "./Icons";
import "./simpleHome.css";

const PRO_SWITCH_COPY = {
  ko: "전체 기기 · 그룹 · 위젯 (프로)",
  en: "All devices · Groups · Widgets (Pro)",
} as const;

export function SimpleHome({ onSwitchToPro }: { onSwitchToPro?: () => void }) {
  const t = useT();
  const lang = useLang();

  return (
    <div className="simple-home" data-testid="simple-app-home">
      <div className="simple-home-panel">
        <aside className="simple-home-devices" aria-label={t("devices.title")}>
          <DeviceList />
          <button
            type="button"
            className="simple-home-pro"
            data-testid="simple-pro-switch"
            onClick={onSwitchToPro}
          >
            <span>{PRO_SWITCH_COPY[lang]}</span>
            <IconArrowRight size={14} aria-hidden="true" />
          </button>
        </aside>
        <div className="simple-home-connect">
          <ConnectCard />
        </div>
      </div>
    </div>
  );
}
