import { useT } from "../lib/i18n";
import { ConnectCard } from "./ConnectCard";
import { DeviceList } from "./DeviceList";
import "./simpleHome.css";

export function SimpleHome() {
  const t = useT();
  return (
    <div className="simple-home" data-testid="simple-app-home">
      <div className="simple-home-panel">
        <div className="simple-home-connect">
          <ConnectCard />
        </div>
        <aside className="simple-home-devices" aria-label={t("devices.title")}>
          <DeviceList />
        </aside>
      </div>
    </div>
  );
}
