import * as surface from "./korean-cross-surface.js";
import { checkedTexts } from "../fixtures/korean-cross-os.mjs";

export { cases } from "../fixtures/korean-composition.mjs";
export { dispose, field } from "./korean-cross-surface.js";

export const { setup, dispatch, setInteractive } = surface;

export function drain(expected) {
  return checkedTexts(surface.drain(), expected);
}
