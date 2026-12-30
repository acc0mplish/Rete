import type { HostState } from "../lib/api";
import { useT } from "../lib/i18n";
import { IconInfo, IconWarn } from "./Icons";

export function ServiceNotice({ runtime, onStart }: { runtime: HostState["runtime"]; onStart: () => void }) {
  const t = useT();
  if (runtime === "running") return null;
  if (runtime === "stopped") {
    return (
      <div className="alert bad" role="alert">
        <IconWarn size={16} />
        <span className="alert-text">{t("host.stopped")}</span>
        <button className="primary-btn small" onClick={onStart}>{t("host.startService")}</button>
      </div>
    );
  }
  if (runtime === "starting") {
    return (
      <div className="alert" role="status">
        <span className="spinner tiny" />
        <span className="alert-text">{t("host.starting")}</span>
      </div>
    );
  }
  if (runtime === "elsewhere") {
    return (
      <div className="alert" role="status">
        <IconInfo size={16} />
        <span className="alert-text">{t("host.elsewhere")}</span>
      </div>
    );
  }
  return (
    <div className="alert warn" role="alert">
      <IconWarn size={16} />
      <span className="alert-text">{t(runtime === "no-console" ? "host.noConsole" : "host.unknown")}</span>
    </div>
  );
}
