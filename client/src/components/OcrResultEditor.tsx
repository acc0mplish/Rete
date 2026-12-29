import { useMemo, useRef, useState } from "react";
import { MAX_OCR_QUERY_LENGTH, MAX_OCR_TEXT_LENGTH, ocrMatchOffsets } from "../lib/ocr-edit";

const labels = {
  en: {
    result: "Recognized text", find: "Find text", next: "Next match", previous: "Previous match",
    none: "No matches", total: (total: number) => `Matches: ${total}`, count: (current: number, total: number) => `${current} of ${total} matches`,
  },
  ko: {
    result: "인식된 텍스트", find: "텍스트 찾기", next: "다음 일치 항목", previous: "이전 일치 항목",
    none: "일치하는 항목 없음", total: (total: number) => `일치 항목 ${total}개`, count: (current: number, total: number) => `전체 ${total}개 중 ${current}번째`,
  },
};

export default function OcrResultEditor({ lang, text, canEdit, onEdit }: {
  lang: keyof typeof labels;
  text: string;
  canEdit: () => boolean;
  onEdit: (text: string) => void;
}) {
  const copy = labels[lang];
  const field = useRef<HTMLTextAreaElement>(null);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<number>();
  const matches = useMemo(() => ocrMatchOffsets(text, query), [text, query]);

  function move(direction: 1 | -1) {
    if (!canEdit() || !field.current || !matches.length) return;
    const current = selected ?? (direction === 1 ? -1 : 0);
    const index = (current + direction + matches.length) % matches.length;
    const offset = matches[index]!;
    field.current.focus();
    field.current.setSelectionRange(offset, offset + query.length);
    setSelected(index);
  }

  const matchStatus = !matches.length ? copy.none
    : selected === undefined ? copy.total(matches.length) : copy.count(selected + 1, matches.length);

  return (
    <div className="rete-screen-ocr-editor"
      onCopy={(event) => event.preventDefault()}
      onCut={(event) => event.preventDefault()}
      onDragStart={(event) => event.preventDefault()}>
      <label>{copy.result}
        <textarea ref={field} value={text} rows={3} maxLength={MAX_OCR_TEXT_LENGTH}
          autoComplete="off" spellCheck={false} autoCorrect="off" autoCapitalize="off"
          onChange={(event) => {
            if (!event.nativeEvent.isTrusted) return;
            setSelected(undefined);
            onEdit(event.target.value);
          }} />
      </label>
      <label>{copy.find}
        <input type="text" value={query} maxLength={MAX_OCR_QUERY_LENGTH}
          autoComplete="off" spellCheck={false} autoCorrect="off" autoCapitalize="off"
          onChange={(event) => {
            if (!event.nativeEvent.isTrusted || !canEdit()) return;
            setQuery(event.target.value);
            setSelected(undefined);
            field.current?.setSelectionRange(0, 0);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            move(event.shiftKey ? -1 : 1);
          }} />
      </label>
      <div className="rete-screen-ocr-actions">
        <button type="button" disabled={!matches.length} onClick={() => move(-1)}>{copy.previous}</button>
        <button type="button" disabled={!matches.length} onClick={() => move(1)}>{copy.next}</button>
      </div>
      <p aria-live="polite">{query && matchStatus}</p>
    </div>
  );
}
