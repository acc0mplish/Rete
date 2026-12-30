// Pure editor model for the fixed synthetic trace, with no browser or Tk dependency.
export function editorModel(trace) {
  return trace.cases.map(({ texts }) => texts.join("")).join("");
}

export function checkedTexts(batch, expected) {
  if (!Array.isArray(batch) || batch.length !== expected.length || batch.some((event, index) =>
    event === null || typeof event !== "object" || Object.keys(event).length !== 2 ||
    !Object.hasOwn(event, "type") || !Object.hasOwn(event, "text") ||
    event.type !== "text" || event.text !== expected[index]
  )) {
    throw new Error("Unexpected RemoteInput output");
  }
  return batch.map(({ text }) => text);
}
