import { useCallback, useEffect, useId, useState, type RefObject } from "react";
import { useLang, type Lang } from "../lib/i18n";
import { watchLocalPower, type BatterySource, type LocalPowerReading } from "../lib/local-power";
import { Popover } from "./Popover";
import styles from "./localPower.css?inline";

const strings = {
  en: {
    device: "This device",
    title: "This device’s power",
    battery: "On battery",
    charging: "Plugged in · Charging",
    pluggedIn: "Plugged in",
  },
  ko: {
    device: "이 기기",
    title: "이 기기 전원",
    battery: "배터리 사용 중",
    charging: "전원 연결됨 · 충전 중",
    pluggedIn: "전원 연결됨",
  },
} satisfies Record<Lang, Record<"device" | "title" | LocalPowerReading["state"], string>>;

export default function LocalPower({ toolbar }: { toolbar: RefObject<HTMLElement | null> }) {
  const copy = strings[useLang()];
  const id = useId();
  const [reading, setReading] = useState<LocalPowerReading | null>(null);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    const navigator = toolbar.current?.ownerDocument.defaultView?.navigator as (Navigator & BatterySource) | undefined;
    return watchLocalPower(navigator, (next) => {
      setReading(next);
      if (!next) close();
    });
  }, [toolbar, close]);

  if (!reading) return null;
  const percent = `${reading.percent}%`;
  return (
    <div className="menu-anchor local-power" data-power-scope="local">
      <style>{styles}</style>
      <button
        type="button"
        className="local-power-button"
        aria-label={`${copy.title} · ${percent} · ${copy[reading.state]}`}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        <span>{copy.device}</span>
        <span>{percent}</span>
      </button>
      {open && (
        <Popover className="local-power-panel" onClose={close}>
          <div id={id} role="status">
            <strong>{copy.title}</strong>
            <div>{copy[reading.state]} · {percent}</div>
          </div>
        </Popover>
      )}
    </div>
  );
}
