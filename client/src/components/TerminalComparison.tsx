import { useLayoutEffect, useReducer, useState, type ChangeEvent, type KeyboardEvent } from "react";
import { useLang } from "../lib/i18n";
import { useStore } from "../lib/store";
import type { TerminalSession } from "../lib/terminal";
import "./terminalComparison.css";

const COPY = {
  ko: {
    select: "비교할 터미널 선택",
    placeholder: "출력 비교 · 읽기 전용",
    relay: (n: number) => `중계 ${n}`,
    close: "닫기",
    output: "터미널 출력",
  },
  en: {
    select: "Select a terminal to compare",
    placeholder: "Compare output · Read only",
    relay: (n: number) => `Relay ${n}`,
    close: "Close",
    output: "Terminal output",
  },
} as const;

const stop = (e: KeyboardEvent) => e.stopPropagation();
const stopKeys = { onKeyDown: stop, onKeyUp: stop, onKeyPress: stop };

const objectKeys = new WeakMap<object, number>();
let nextObjectKey = 0;
function objectKey(value: object): number {
  let key = objectKeys.get(value);
  if (key === undefined) objectKeys.set(value, (key = ++nextObjectKey));
  return key;
}

function optionLabel(s: TerminalSession): string {
  if (s.number === null) return s.hostName;
  return s.hostName ? `${s.hostName} #${s.number}` : `#${s.number}`;
}

function ComparePreview({ session, label }: { session: TerminalSession; label: string }) {
  const [lines, setLines] = useState<readonly string[]>([]);
  useLayoutEffect(() => {
    setLines([]);
    return session.observeOutputPreview(setLines);
  }, [session]);
  return (
    <pre data-testid="terminal-compare-output" role="region" aria-label={label}>
      {lines.join("\n")}
    </pre>
  );
}

export function TerminalComparison({ current }: { current: TerminalSession }) {
  const sessions = useStore((st) => st.sessions);
  const parkedTabs = useStore((st) => st.parkedTabs);
  const lang = useLang();
  const copy = lang === "ko" ? COPY.ko : COPY.en;
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const [selected, setSelected] = useState<TerminalSession | null>(null);

  useLayoutEffect(() => {
    const offs: Array<() => void> = [];
    for (const s of sessions) {
      if (s.kind === "terminal") offs.push(s.subscribe(bump));
    }
    return () => { for (const off of offs) off(); };
  }, [sessions]);

  const eligible = sessions.filter((s): s is TerminalSession =>
    s.kind === "terminal" && !parkedTabs.includes(s) && s.canPreviewOutput);
  const candidates = eligible.filter((s) => s !== current);
  const relayOrdinals = new Map<string, number>();
  for (const s of eligible) {
    if (!relayOrdinals.has(s.server)) relayOrdinals.set(s.server, relayOrdinals.size + 1);
  }
  const groups: Array<{ ordinal: number; items: TerminalSession[] }> = [];
  for (const s of candidates) {
    const ordinal = relayOrdinals.get(s.server)!;
    let group = groups.find((g) => g.ordinal === ordinal);
    if (!group) groups.push((group = { ordinal, items: [] }));
    group.items.push(s);
  }
  groups.sort((a, b) => a.ordinal - b.ordinal);

  const currentReady = sessions.includes(current) && !parkedTabs.includes(current) && current.canPreviewOutput;
  const active = currentReady && selected !== null && candidates.includes(selected) ? selected : null;
  useLayoutEffect(() => {
    if (selected !== null && active === null) setSelected(null);
  }, [selected, active]);

  if (!currentReady || candidates.length === 0) return null;

  const choose = (e: ChangeEvent<HTMLSelectElement>) => {
    const id = e.target.value;
    setSelected(id ? candidates.find((s) => s.id === id) ?? null : null);
  };

  return (
    <div className={`term-compare${active ? " is-open" : ""}`}>
      <div className="term-compare-bar">
        <select
          data-testid="terminal-compare-select"
          aria-label={copy.select}
          value={active ? active.id : ""}
          onChange={choose}
          {...stopKeys}
        >
          <option value="">{copy.placeholder}</option>
          {groups.map((g) => (
            <optgroup key={g.ordinal} label={copy.relay(g.ordinal)}>
              {g.items.map((s) => (
                <option key={s.id} value={s.id}>{optionLabel(s)}</option>
              ))}
            </optgroup>
          ))}
        </select>
        {active && (
          <button
            type="button"
            data-testid="terminal-compare-close"
            aria-label={copy.close}
            onClick={() => setSelected(null)}
            {...stopKeys}
          >
            {copy.close}
          </button>
        )}
      </div>
      {active && (
        <ComparePreview
          key={`${objectKey(current)}:${objectKey(active)}`}
          session={active}
          label={copy.output}
        />
      )}
    </div>
  );
}
