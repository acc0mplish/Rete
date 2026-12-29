import { useEffect, useId, useRef, useState } from "react";
import { useLang } from "../lib/i18n";
import { localToolPreferences } from "../lib/local-tool-preferences";
import { insertSnippet, type DraftInsertion } from "../lib/snippet-insert";
import { readSnippets, SNIPPETS_KEY } from "../lib/snippet-storage";
import { searchSnippets, type Snippet } from "../lib/snippets";
import { localToolAvailable } from "../modules/local-tools";
import "./snippetPicker.css";

const copy = {
  en: {
    open: "Insert local snippet",
    search: "Search snippets",
    close: "Close snippets",
    empty: "No matching snippets.",
    storage: "Local snippets are unavailable.",
    changed: "The snippet changed. Choose again.",
  },
  ko: {
    open: "로컬 스니펫 삽입",
    search: "스니펫 검색",
    close: "스니펫 닫기",
    empty: "일치하는 스니펫이 없습니다.",
    storage: "로컬 스니펫을 읽을 수 없습니다.",
    changed: "스니펫이 변경되었습니다. 다시 선택하세요.",
  },
};

type PickerProps = {
  generation: number;
  getEditor: () => HTMLTextAreaElement | null;
  onInsert: (value: DraftInsertion, generation: number) => void;
};

function allowed(generation: number) {
  return localToolAvailable("ui.snippets") && localToolPreferences().snippetAccessAllowed(generation);
}

function load(generation: number): ReturnType<typeof readSnippets> {
  if (!allowed(generation)) return { error: "storage" };
  try {
    return readSnippets(window.localStorage);
  } catch {
    return { error: "storage" };
  }
}

export default function SnippetPicker(props: PickerProps) {
  const strings = copy[useLang()];
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  return (
    <div className="snippet-picker" onKeyDown={(event) => {
      if (open && event.key === "Escape" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        close();
      }
    }}>
      <button className="ghost-btn small" type="button" ref={trigger} aria-expanded={open}
        aria-controls={open ? id : undefined} onClick={() => {
          if (!allowed(props.generation)) {
            setOpen(false);
            localToolPreferences().refresh();
          } else setOpen(!open);
        }}>
        {strings.open}
      </button>
      {open && <SnippetResults {...props} id={id} strings={strings} close={close} onInsert={(insertion, generation) => {
        setOpen(false);
        props.onInsert(insertion, generation);
      }} />}
    </div>
  );
}

function SnippetResults({ id, strings, close, generation, getEditor, onInsert }:
  PickerProps & { id: string; strings: typeof copy.en; close: () => void }) {
  const [list, setList] = useState(() => load(generation));
  const [query, setQuery] = useState("");
  const [changed, setChanged] = useState(false);
  const results = searchSnippets("entries" in list ? list.entries : [], query);
  useEffect(() => {
    function refresh(event: StorageEvent) {
      if (event.key !== null && event.key !== SNIPPETS_KEY) return;
      const latest = load(generation);
      if ("error" in latest) setQuery("");
      setList(latest);
    }
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }, [generation]);

  function select(entry: Snippet) {
    const latest = load(generation);
    if ("error" in latest) {
      close();
      localToolPreferences().refresh();
      return;
    }
    const current = latest.entries.find(({ id, text }) => id === entry.id && text === entry.text);
    if (!current) {
      setList(latest);
      setChanged(true);
      return;
    }
    const editor = getEditor();
    if (!editor) return;
    const insertion = insertSnippet(editor.value, editor.selectionStart, editor.selectionEnd, current.text);
    if (insertion) onInsert(insertion, generation);
  }

  return (
    <div id={id} className="snippet-picker__results">
      <input type="search" aria-label={strings.search} placeholder={strings.search} autoFocus
        autoComplete="off" spellCheck={false} value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault();
          }
        }} />
      <button className="ghost-btn small" type="button" onClick={close}>{strings.close}</button>
      {"error" in list ? <p role="alert">{strings.storage}</p> :
        changed ? <p role="status">{strings.changed}</p> : results.length === 0 && <p role="status">{strings.empty}</p>}
      {results.length > 0 && (
        <ul>
          {results.map((entry) => <li key={entry.id}>
            {/* Replace the pressed button when another tab edits this id. */}
            <button key={entry.text} type="button" onClick={() => select(entry)}>{entry.text}</button>
          </li>)}
        </ul>
      )}
    </div>
  );
}
