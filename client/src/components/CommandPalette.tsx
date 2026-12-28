import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyEvent } from "react";
import { currentPaletteAction, filterPaletteActions, paletteShortcut, type PaletteAction } from "../lib/palette-actions";
import "./commandPalette.css";

const copy = {
  en: { title: "Command palette", search: "Search commands", close: "Close", empty: "No matching commands" },
  ko: { title: "명령 팔레트", search: "명령 검색", close: "닫기", empty: "일치하는 명령 없음" },
};

const otherDialog = 'dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"]';
const editing = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]';

// The dialog stops App's window handler, so keep its WebView defaults local.
export function guardPaletteKey(
  event: Pick<ReactKeyEvent, "type" | "key" | "ctrlKey" | "metaKey" | "keyCode" | "stopPropagation" | "preventDefault">,
  desktop: boolean,
  composing: boolean,
) {
  event.stopPropagation();
  if (composing || event.keyCode === 229) return false;
  if (desktop && event.type === "keydown" && (event.key === "F5" ||
    ((event.ctrlKey || event.metaKey) && ["r", "p", "f", "g", "j", "u"].includes(event.key.toLowerCase())))) {
    event.preventDefault();
  }
  return true;
}

export function paletteEnter(
  pending: PaletteAction | null,
  current: PaletteAction | null,
  event: Pick<KeyboardEvent, "type" | "repeat" | "isComposing" | "keyCode">,
): { pending: PaletteAction | null; chosen: PaletteAction | null } {
  if (event.isComposing || event.keyCode === 229) return { pending: null, chosen: null };
  if (event.type === "keydown") return { pending: event.repeat ? pending : current, chosen: null };
  return {
    pending: null,
    chosen: event.type === "keyup" && !event.repeat && pending && current ? currentPaletteAction([current], pending) : null,
  };
}

export function paletteCloseKey(
  armed: { current: boolean },
  event: Pick<KeyboardEvent, "key" | "type" | "repeat" | "isComposing" | "keyCode" | "preventDefault">,
  focused: boolean,
) {
  if (event.key === "Enter") event.preventDefault();
  if (!focused || event.isComposing || event.keyCode === 229 || event.key !== "Enter") {
    armed.current = false;
    return false;
  }
  if (event.type === "keydown") {
    if (!event.repeat) armed.current = true;
    return false;
  }
  const close = event.type === "keyup" && !event.repeat && armed.current;
  armed.current = false;
  return close;
}

// Native dialog.close() can restore focus before the held key is released.
export function guardPaletteEnter(host: Window, isOpen: () => boolean) {
  const guard = new AbortController();
  const options = { capture: true, signal: guard.signal };
  function filter(event: KeyboardEvent) {
    if (event.key !== "Enter") return;
    const release = event.type === "keyup";
    if (release || !event.repeat) guard.abort();
    if ((release || event.repeat) && !isOpen()) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }
  host.addEventListener("keydown", filter, options);
  host.addEventListener("keyup", filter, options);
  host.addEventListener("blur", () => guard.abort(), { signal: guard.signal });
  return guard;
}

export function CommandPalette({ actions, lang, onChoose, blocked, relay }: {
  actions: readonly PaletteAction[];
  lang: "ko" | "en";
  onChoose: (action: PaletteAction) => void;
  blocked: boolean;
  relay: string;
}) {
  const t = copy[lang];
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const pending = useRef<PaletteAction | null>(null);
  const closeArmed = useRef(false);
  const enterGuard = useRef<AbortController | null>(null);
  const composing = useRef(false);
  const [renaming, setRenaming] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<PaletteAction | null>(null);
  const results = filterPaletteActions(actions, query);
  const active = selected ? currentPaletteAction(results, selected) : null;
  const activeIndex = active ? results.indexOf(active) : -1;

  function isRenaming() {
    return !!trigger.current?.closest(".devices")?.querySelector(".device-rename");
  }

  function cancelKeys() {
    closeArmed.current = false;
    pending.current = null;
    composing.current = false;
  }

  function clear() {
    cancelKeys();
    setQuery("");
    setSelected(null);
  }

  function close() {
    clear();
    dialog.current?.close();
    const previous = opener.current;
    opener.current = null;
    if (previous?.isConnected) previous.focus();
  }

  function open() {
    const panel = dialog.current;
    if (!panel || blocked || isRenaming() || document.querySelector(otherDialog)) return false;
    const focused = document.activeElement;
    opener.current = focused instanceof HTMLElement && focused !== document.body ? focused : trigger.current;
    setQuery("");
    setSelected(filterPaletteActions(actions, "")[0] ?? null);
    panel.showModal();
    input.current?.focus();
    return true;
  }

  useEffect(() => () => enterGuard.current?.abort(), []);

  useLayoutEffect(() => {
    const devices = trigger.current?.closest(".devices");
    if (!devices) return;
    const sync = () => setRenaming(isRenaming());
    const observer = new MutationObserver(sync);
    observer.observe(devices, { childList: true, subtree: true });
    sync();
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    pending.current = null;
    setSelected(null);
  }, [relay]);

  useEffect(() => {
    function onShortcut(event: KeyboardEvent) {
      if (blocked || !paletteShortcut(event)) return;
      if (event.composedPath().some((target) => target instanceof Element && target.closest(editing))) return;
      if (document.activeElement?.closest(editing)) return;
      if (open()) event.preventDefault();
    }
    window.addEventListener("keydown", onShortcut);
    window.addEventListener("blur", cancelKeys);
    return () => {
      window.removeEventListener("keydown", onShortcut);
      window.removeEventListener("blur", cancelKeys);
    };
  });

  useEffect(() => {
    if ((blocked || renaming) && dialog.current?.open) close();
  }, [blocked, renaming]);

  useEffect(() => {
    if (pending.current && (!active || !currentPaletteAction([active], pending.current))) pending.current = null;
    if (activeIndex < 0 || !dialog.current?.open) return;
    document.getElementById(`${id}-option-${activeIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [active, activeIndex, id]);

  function choose(action: PaletteAction) {
    if (blocked || isRenaming() || !dialog.current?.open) return;
    const latest = currentPaletteAction(actions, action);
    if (!latest) return;
    close();
    onChoose(latest);
  }

  function onCloseKey(event: ReactKeyEvent<HTMLButtonElement>) {
    const focused = document.activeElement === event.currentTarget && !blocked && !composing.current;
    if (paletteCloseKey(closeArmed, event.nativeEvent, focused)) close();
  }

  function onKey(event: ReactKeyEvent<HTMLDialogElement>) {
    if (!guardPaletteKey(event, import.meta.env.RETE_DESKTOP, composing.current || event.nativeEvent.isComposing)) {
      pending.current = null;
      return;
    }
    if (event.type === "keydown" && event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.target !== input.current || document.activeElement !== input.current || blocked) {
      pending.current = null;
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const next = paletteEnter(pending.current, active, event.nativeEvent);
      pending.current = next.pending;
      if (next.chosen) choose(next.chosen);
      return;
    }
    if (event.type !== "keydown") return;
    pending.current = null;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const index = activeIndex < 0
        ? (event.key === "ArrowDown" ? 0 : results.length - 1)
        : (activeIndex + (event.key === "ArrowDown" ? 1 : -1) + results.length) % results.length;
      setSelected(results[index] ?? null);
    }
  }

  return (
    <>
      <button ref={trigger} type="button" className="ghost-btn" aria-haspopup="dialog"
        aria-keyshortcuts="Control+k Meta+k" aria-controls={id} disabled={blocked} aria-disabled={renaming || undefined}
        tabIndex={renaming ? -1 : undefined} onClick={open}
        onPointerDown={(event) => {
          if (isRenaming()) event.preventDefault();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && event.repeat) event.preventDefault();
        }}>
        {t.title}
      </button>
      <dialog ref={dialog} id={id} className="command-palette" aria-labelledby={`${id}-title`}
        onKeyDownCapture={(event) => {
          if (event.key !== "Enter" || (enterGuard.current && !enterGuard.current.signal.aborted)) return;
          enterGuard.current = guardPaletteEnter(window, () => !!dialog.current?.open);
        }}
        onKeyDown={onKey} onKeyUp={onKey} onCancel={(event) => {
          event.preventDefault();
          if (!composing.current) close();
        }}
        onClose={() => {
          if (!dialog.current?.open) clear();
        }}
        data-tauri-drag-region="false">
        <div className="command-palette-header">
          <h2 id={`${id}-title`}>{t.title}</h2>
          <button type="button" className="ghost-btn" onClick={close}
            onKeyDown={onCloseKey} onKeyUp={onCloseKey} onBlur={cancelKeys}
            onCompositionStart={() => { cancelKeys(); composing.current = true; }}
            onCompositionEnd={() => { composing.current = false; }}>
            {t.close}
          </button>
        </div>
        <input ref={input} className="command-palette-search" type="text" role="combobox"
          aria-label={t.search} placeholder={t.search} aria-autocomplete="list" aria-expanded="true"
          aria-controls={`${id}-results`}
          aria-activedescendant={activeIndex < 0 ? undefined : `${id}-option-${activeIndex}`}
          autoComplete="off" value={query} onBlur={() => { pending.current = null; composing.current = false; }}
          onCompositionStart={() => { composing.current = true; pending.current = null; }}
          onCompositionEnd={() => { composing.current = false; }}
          onChange={(event) => {
            const value = event.currentTarget.value;
            pending.current = null;
            setQuery(value);
            setSelected(filterPaletteActions(actions, value)[0] ?? null);
          }} />
        <ul id={`${id}-results`} className="command-palette-results" role="listbox" aria-label={t.search}>
          {results.map((action, index) => (
            <li key={`${index}:${JSON.stringify(action, (key, value: unknown) => key === "searchName" ? undefined : value)}`}
              id={`${id}-option-${index}`} role="option" aria-selected={index === activeIndex}
              className="command-palette-option" onClick={() => choose(action)}>
              <span>{action.label}</span>
              {action.hint && <span className="command-palette-hint">{action.hint}</span>}
            </li>
          ))}
        </ul>
        {!results.length && <p className="command-palette-empty" role="status">{t.empty}</p>}
      </dialog>
    </>
  );
}
