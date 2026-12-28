export function normalizeDeviceSearch(value: string): string {
  return value.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
}

export function matchesDeviceSearch(label: string, name: string, code: string, query: string): boolean {
  const search = normalizeDeviceSearch(query);
  if (!search || normalizeDeviceSearch(label).includes(search) || normalizeDeviceSearch(name).includes(search)) {
    return true;
  }

  const compactSearch = search.replace(/ /g, "");
  const compactCode = code.replace(/\s/g, "");
  return /^[0-9]+$/.test(compactSearch) && /^[0-9]+$/.test(compactCode) && compactCode.includes(compactSearch);
}
