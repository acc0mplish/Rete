import { useRef, type FormHTMLAttributes } from "react";
import { isImeKey } from "../../lib/ime-key.ts";

type ImeFormHandlers = Pick<FormHTMLAttributes<HTMLFormElement>,
  "onCompositionStart" | "onCompositionEnd" | "onBlur" | "onKeyDown" | "onKeyUp" | "onSubmitCapture">;

function isTextInput(target: EventTarget): target is HTMLInputElement {
  const input = target as Partial<HTMLInputElement>;
  return input.tagName === "INPUT" && (input.type === "text" || input.type === "search");
}

export function useImeForm(): ImeFormHandlers {
  const composing = useRef<HTMLInputElement | null>(null);
  const pendingEnter = useRef<HTMLInputElement | null>(null);

  return {
    onCompositionStart({ target }) {
      if (pendingEnter.current !== target) pendingEnter.current = null;
      if (isTextInput(target)) composing.current = target;
    },
    onCompositionEnd({ target }) {
      if (composing.current === target) composing.current = null;
    },
    onBlur({ target }: { target: EventTarget }) {
      if (composing.current === target) composing.current = null;
      if (pendingEnter.current === target) pendingEnter.current = null;
    },
    onKeyDown(event) {
      const { target, key, nativeEvent, repeat } = event;
      if (pendingEnter.current !== target) pendingEnter.current = null;
      if (isTextInput(target) && isImeKey(nativeEvent, composing.current === target)) {
        if (key === "Enter") pendingEnter.current = target;
        if (key === "Escape") event.stopPropagation();
      } else if (key === "Enter" && !repeat) {
        pendingEnter.current = null;
      }
    },
    onKeyUp({ target, key }) {
      if (key === "Enter" || pendingEnter.current !== target) pendingEnter.current = null;
    },
    onSubmitCapture(event) {
      // Composition can end before the confirming Enter triggers a submit.
      if (pendingEnter.current === null) return;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}
