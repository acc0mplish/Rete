import { useId, useRef, useState, useSyncExternalStore } from "react";
import { localToolPreferences } from "../lib/local-tool-preferences";
import { useLang, type Lang } from "../lib/i18n";
import { searchSnippets, type Snippet } from "../lib/snippets";
import { changeSnippets, readSnippets } from "../lib/snippet-storage";
import { localToolAvailable } from "../modules/local-tools";
import "./localSnippets.css";

type CopyKey = "title" | "hint" | "search" | "text" | "save" | "edit" | "cancel" | "remove" |
  "noResults" | "saved" | "deleted" | "secret" | "invalidText" | "empty" | "storage" | "full" | "changed";

const copy: Record<Lang, Record<CopyKey, string>> = {
  en: {
    title: "Local snippets",
    hint: "Plain text is stored in this app’s local storage. Keep passwords, keys and codes out.",
    search: "Search snippets",
    text: "Snippet text",
    save: "Save snippet",
    edit: "Edit",
    cancel: "Cancel edit",
    remove: "Delete",
    noResults: "No matching snippets.",
    saved: "Snippet saved.",
    deleted: "Snippet deleted.",
    secret: "Possible secret detected. The text was cleared.",
    invalidText: "Enter up to 4,096 characters of plain text. The text was cleared.",
    empty: "Enter snippet text.",
    storage: "Local storage is unavailable or unreadable.",
    full: "Delete a snippet before saving another (limit 50).",
    changed: "This snippet changed in another window. The list has been refreshed.",
  },
  ko: {
    title: "로컬 스니펫",
    hint: "일반 텍스트를 이 앱의 로컬 저장소에 보관합니다. 비밀번호, 키, 인증 코드는 입력하지 마세요.",
    search: "스니펫 검색",
    text: "스니펫 본문",
    save: "스니펫 저장",
    edit: "편집",
    cancel: "편집 취소",
    remove: "삭제",
    noResults: "일치하는 스니펫이 없습니다.",
    saved: "스니펫을 저장했습니다.",
    deleted: "스니펫을 삭제했습니다.",
    secret: "비밀값으로 의심되는 본문을 지웠습니다.",
    invalidText: "일반 텍스트를 4,096자 이내로 입력하세요. 본문을 지웠습니다.",
    empty: "스니펫 본문을 입력하세요.",
    storage: "로컬 저장소에 접근할 수 없거나 저장 데이터를 읽을 수 없습니다.",
    full: "스니펫을 새로 저장하려면 기존 항목을 삭제하세요 (최대 50개).",
    changed: "다른 창에서 스니펫이 변경되어 목록을 새로 고쳤습니다.",
  },
};

function panelStorage(generation: number): Parameters<typeof readSnippets>[0] {
  function checked() {
    if (!localToolPreferences().snippetAccessAllowed(generation)) throw new Error("Snippet access denied");
    return window.localStorage;
  }
  return {
    getItem: (key) => checked().getItem(key),
    setItem: (key, value) => checked().setItem(key, value),
    removeItem: (key) => checked().removeItem(key),
  };
}

export default function LocalSnippets() {
  return localToolAvailable("ui.snippets") ? <SnippetSwitch /> : null;
}

function SnippetSwitch() {
  const preferences = localToolPreferences();
  const key = useSyncExternalStore(preferences.subscribe, preferences.snippetPanelKey, () => null);
  return key === null ? null : <SnippetPanel key={key} generation={key} />;
}

function SnippetPanel({ generation }: { generation: number }) {
  const lang = useLang();
  const [open, setOpen] = useState(false);

  return (
    <details className="local-snippets" lang={lang} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{copy[lang].title}</summary>
      {open && <SnippetEditor strings={copy[lang]} generation={generation} />}
    </details>
  );
}

function SnippetEditor({ strings, generation }: { strings: Record<CopyKey, string>; generation: number }) {
  const storage = panelStorage(generation);
  const id = useId();
  const editor = useRef<HTMLTextAreaElement>(null);
  const [list, setList] = useState(() => readSnippets(storage));
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<Snippet>();
  const [error, setError] = useState<Extract<ReturnType<typeof changeSnippets>, { error: string }>["error"]>();
  const [status, setStatus] = useState<CopyKey>();
  const results = searchSnippets("entries" in list ? list.entries : [], query);
  const rejected = error === "secret" || error === "empty" || error === "invalidText";

  function setDraft(entry?: Snippet) {
    setEditing(entry);
    if (editor.current) {
      editor.current.value = entry?.text ?? "";
      editor.current.focus();
    }
  }

  function change(request: Parameters<typeof changeSnippets>[1]) {
    const result = changeSnippets(storage, request);
    setError(undefined);
    setStatus(undefined);
    if ("error" in result) {
      if (result.error === "storage" && !localToolPreferences().snippetAccessAllowed(generation)) {
        setDraft();
        setQuery("");
        setList({ error: "storage" });
        localToolPreferences().refresh();
      } else if (result.error === "changed") {
        setList(readSnippets(storage));
        setDraft();
      } else if (result.error === "secret" || result.error === "empty" || result.error === "invalidText") {
        if (editor.current) {
          editor.current.value = "";
          editor.current.focus();
        }
      }
      setError(result.error);
      return;
    }
    setList(result);
    if (!("remove" in request) || editing?.id === request.remove.id) setDraft();
    else editor.current?.focus();
    setStatus("remove" in request ? "deleted" : "saved");
  }

  return (
    <div className="local-snippets__body">
      <p id={`${id}-hint`}>{strings.hint}</p>
      <label htmlFor={`${id}-text`}>{strings.text}</label>
      <textarea id={`${id}-text`} ref={editor} rows={4}
        aria-invalid={rejected || undefined} aria-describedby={`${id}-hint`}
        autoComplete="off" spellCheck={false} onChange={() => {
          if (rejected) setError(undefined);
        }} />
      <div className="local-snippets__actions">
        <button type="button" className="primary-btn" onClick={() => {
          if (editor.current) change({ text: editor.current.value, previous: editing });
        }}>{strings.save}</button>
        {editing && <button type="button" className="ghost-btn" onClick={() => {
          setError(undefined);
          setStatus(undefined);
          setDraft();
        }}>{strings.cancel}</button>}
      </div>
      {(error || "error" in list) && <p role="alert">{strings[error ?? "storage"]}</p>}
      <div role="status">{status && strings[status]}</div>
      <label htmlFor={`${id}-search`}>{strings.search}</label>
      <input id={`${id}-search`} type="search" value={query} maxLength={4096} autoComplete="off" spellCheck={false}
        onChange={(event) => setQuery(event.currentTarget.value)} />
      {"entries" in list && (results.length ? (
        <ul>
          {results.map((entry) => {
            const previewId = `${id}-${entry.id}`;
            const preview = Array.from(entry.text.trim());
            return (
              <li key={entry.id}>
                <p id={previewId}>{preview.length > 160 ? `${preview.slice(0, 160).join("")}…` : entry.text}</p>
                <div className="local-snippets__actions">
                  <button type="button" className="ghost-btn" aria-describedby={previewId} onClick={() => {
                    setError(undefined);
                    setStatus(undefined);
                    if (localToolPreferences().snippetAccessAllowed(generation)) setDraft(entry);
                    else localToolPreferences().refresh();
                  }}>{strings.edit}</button>
                  <button type="button" className="danger-ghost" aria-describedby={previewId}
                    onClick={() => change({ remove: entry })}>{strings.remove}</button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : <p>{strings.noResults}</p>)}
    </div>
  );
}
