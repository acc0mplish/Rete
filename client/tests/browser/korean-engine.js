import * as surface from "./korean-cross-surface.js";
import { checkedTexts } from "../fixtures/korean-cross-os.mjs";

const updates = [];
const ends = [];
let field;

function observe(event) {
  updates.push([event.data, event.isTrusted]);
}

function observeEnd(event) {
  ends.push(event.data);
}

export async function setup() {
  document.documentElement.lang = "ko";
  await surface.setup();
  field = surface.field();
  field.addEventListener("compositionupdate", observe, { capture: true });
  field.addEventListener("compositionend", observeEnd, { capture: true });
}

export function drain(wantedTexts, wantedUpdates, wantedEnds) {
  const observed = updates.splice(0);
  if (observed.length !== wantedUpdates.length || observed.some(([text, trusted], index) =>
    text !== wantedUpdates[index] || !trusted
  )) {
    throw new Error("Unexpected Chrome composition update");
  }
  const ended = ends.splice(0);
  if (ended.length !== wantedEnds.length || ended.some((text, index) => text !== wantedEnds[index])) {
    throw new Error("Unexpected Chrome composition end");
  }
  if (document.activeElement !== field || !document.hasFocus() || document.hidden) {
    throw new Error("RemoteInput lost focus during capture");
  }
  return { texts: checkedTexts(surface.drain(), wantedTexts),
    updates: observed.map(([text]) => text) };
}

export function dispose() {
  field?.removeEventListener("compositionupdate", observe, { capture: true });
  field?.removeEventListener("compositionend", observeEnd, { capture: true });
  field = undefined;
  ends.length = 0;
  updates.length = 0;
  surface.dispose();
}
