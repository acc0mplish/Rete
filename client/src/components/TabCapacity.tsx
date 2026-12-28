import { useLang } from "../lib/i18n";
import { useStore } from "../lib/store";
import { tabCapacityText } from "../lib/tab-limit";
import styles from "./tabCapacity.css?inline";

export function TabCapacity() {
  const count = useStore((s) => s.sessions.length);
  const hidden = useStore((s) => s.parkedTabs.length);
  const lang = useLang();

  if (count === 0) return null;

  return (
    <>
      <style>{styles}</style>
      <p className="tab-capacity" data-testid="tab-capacity" role="status">
        {tabCapacityText(count, hidden, lang)}
      </p>
    </>
  );
}
