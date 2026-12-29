import { lazy, Suspense, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useLang } from "../lib/i18n";
import { localToolPreferences } from "../lib/local-tool-preferences";
import type { DraftInsertion } from "../lib/snippet-insert";
import type { TerminalSession } from "../lib/terminal";
import { localToolAvailable } from "../modules/local-tools";

const SnippetPicker = import.meta.env.VITE_RETE_LOCAL_SNIPPETS === "1"
  ? lazy(() => import("./SnippetPicker"))
  : null;

function useSnippetGeneration() {
  const preferences = localToolPreferences();
  return useSyncExternalStore(preferences.subscribe, preferences.snippetPanelKey, () => null);
}

type ControlledDraft = {
  value: string;
  onChange: (value: string) => void;
};

// The channel owner supplies and scopes the in-memory value.
export function ChatComposer({ channelId, ...draft }: ControlledDraft & { channelId: string | null }) {
  if (!channelId) return null;
  return <DraftEditor key={channelId} {...draft} kind="chat" />;
}

function DraftEditor({ value, onChange, kind }: ControlledDraft & { kind: "terminal" | "chat" }) {
  const lang = useLang();
  const id = useId();
  const editor = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const pending = useRef<(DraftInsertion & { generation: number }) | null>(null);
  const label = kind === "terminal"
    ? (lang === "ko" ? "로컬 터미널 초안" : "Local terminal draft")
    : (lang === "ko" ? "채팅 초안" : "Chat draft");

  useLayoutEffect(() => {
    const insertion = pending.current;
    pending.current = null;
    if (insertion && editor.current?.value === insertion.value
      && localToolPreferences().snippetAccessAllowed(insertion.generation)) {
      editor.current.setSelectionRange(insertion.caret, insertion.caret);
    }
  });

  return (
    <div className="snippet-draft" onKeyDown={(event) => event.stopPropagation()}>
      <label htmlFor={id}>{label}</label>
      <textarea
        id={id}
        ref={editor}
        value={value}
        rows={2}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => onChange(event.currentTarget.value)}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onBlur={() => { composing.current = false; }}
      />
      {SnippetPicker && localToolAvailable("ui.snippets") && (
        <DraftPicker getEditor={() => composing.current ? null : editor.current} onInsert={(insertion, generation) => {
          const field = editor.current;
          if (!field) return;
          field.focus();
          if (!localToolPreferences().snippetAccessAllowed(generation)) {
            localToolPreferences().refresh();
            return;
          }
          if (field.value === insertion.value) {
            field.setSelectionRange(insertion.caret, insertion.caret);
          } else {
            pending.current = { ...insertion, generation };
            onChange(insertion.value);
          }
        }} />
      )}
    </div>
  );
}

function DraftPicker(props: {
  getEditor: () => HTMLTextAreaElement | null;
  onInsert: (value: DraftInsertion, generation: number) => void;
}) {
  const generation = useSnippetGeneration();
  return SnippetPicker && generation !== null ? (
    <Suspense fallback={null}><SnippetPicker key={generation} generation={generation} {...props} /></Suspense>
  ) : null;
}

export function TerminalDraft({ session }: { session: TerminalSession }) {
  if (!SnippetPicker || !localToolAvailable("ui.snippets")) return null;
  return <OptedInTerminalDraft session={session} />;
}

function OptedInTerminalDraft({ session }: { session: TerminalSession }) {
  const generation = useSnippetGeneration();
  const [owner, setOwner] = useState({ session, revision: 0 });
  // A replacement object can reuse all visible session identifiers.
  if (owner.session !== session) setOwner({ session, revision: owner.revision + 1 });
  if (generation === null || owner.session !== session) return null;
  return <TerminalDraftEditor key={`${generation}:${owner.revision}`} />;
}

function TerminalDraftEditor() {
  const [value, setValue] = useState("");
  return <DraftEditor kind="terminal" value={value} onChange={setValue} />;
}
