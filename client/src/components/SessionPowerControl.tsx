import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { useLang } from "../lib/i18n";
import type { SessionPowerController } from "../lib/session-power";
import { Popover } from "./Popover";
import SessionPower from "./SessionPower";
import styles from "./sessionPowerControl.css?inline";

const hostPowerLabel = { en: "Remote host power", ko: "원격 호스트 전원" };

export default function SessionPowerControl({ controller }: { controller: SessionPowerController }) {
  const label = hostPowerLabel[useLang()];
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => {
    const trigger = button.current;
    if (trigger?.parentElement?.contains(trigger.ownerDocument.activeElement)) trigger.focus();
    setOpen(false);
  }, []);

  useLayoutEffect(() => () => { void controller.cancel(); }, [controller]);

  return (
    <div className="menu-anchor session-power-control" data-power-scope="remote">
      <style>{styles}</style>
      <button ref={button} className="session-power-trigger" type="button"
        aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}>
        {label}
      </button>
      {open && (
        <Popover className="session-power-popover" onClose={close}>
          <div id={id}><SessionPower controller={controller} /></div>
        </Popover>
      )}
    </div>
  );
}
