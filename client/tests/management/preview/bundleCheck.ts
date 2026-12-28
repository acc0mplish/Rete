export type BundleKind = "preview" | "console" | "personal";

const mounts = {
  preview: "rete-management-preview",
  console: "rete-management",
  personal: "root",
} as const;
const previewMarkers = ["시험 데이터", "서울 운영센터", "rete-ms-scenarios"];
const management = /\/api\/management(?=[/?#\s"'\x60<>()]|$)/;
const consoleApi = /(["'\x60])\/api\/management\1/;
const consoleLogin = /(["'\x60])\/auth\/login\1/;
const consoleLogout = /(["'\x60])\/auth\/logout\1/;
const login = /\/auth\/login(?=[/?#\s"'\x60<>()]|$)/;
const logout = /\/auth\/logout(?=[/?#\s"'\x60<>()]|$)/;
const trust = /(["'\x60])\/api\/management\/trust\1/;
const trustGlobal = new RegExp(trust.source, "g");

function attributes(source: string, rejectDuplicates = false): Map<string, string> {
  const result = new Map<string, string>();
  for (const [, name, doubleQuoted, singleQuoted, bare] of source.matchAll(
    /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g,
  )) {
    const key = name.toLowerCase();
    if (rejectDuplicates && result.has(key)) throw new Error("Missing preview connection policy");
    if (!result.has(key)) result.set(key, doubleQuoted ?? singleQuoted ?? bare ?? "");
  }
  return result;
}

function deniesConnections(policy: string): boolean {
  if (policy.includes("&")) return false;
  const connect = policy.split(";").map(directive => directive.trim().split(/\s+/))
    .find(([name]) => name.toLowerCase() === "connect-src");
  return connect?.length === 2 && connect[1] === "'none'";
}

// Only consume the supported Vite document prefix. Skipping even plain text
// here can miss the browser implicitly closing the head before the policy.
function hasEarlyPolicy(html: string): boolean {
  const trivia = /(?:[\t\n\f\r ]|<!--(?!-?>)(?:(?!--)[\s\S])*-->)+/y;
  const tag = /<(html|head|meta|link|title|style|script)((?:[\t\n\f\r ]+[a-z_:][\w:.-]*(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"[^"<]*"|'[^'<]*'|[^\s"'=<>`]+))?)*)[\t\n\f\r ]*(\/?)>/iy;
  let offset = 0;
  function consume(pattern: RegExp): RegExpExecArray | null {
    pattern.lastIndex = offset;
    const match = pattern.exec(html);
    if (match) offset = pattern.lastIndex;
    return match;
  }

  consume(trivia);
  if (consume(/<!doctype[\t\n\f\r ]+html[\t\n\f\r ]*>/iy)) consume(trivia);
  let element = consume(tag);
  if (element?.[1].toLowerCase() === "html" && !element[3]) {
    attributes(element[2], true);
    consume(trivia);
    element = consume(tag);
  }
  if (element?.[1].toLowerCase() !== "head" || element[3]) return false;
  attributes(element[2], true);

  while (true) {
    consume(trivia);
    const next = consume(tag);
    if (!next) return false;
    const name = next[1].toLowerCase();
    const attrs = attributes(next[2], true);
    if (name === "meta") {
      if (attrs.get("http-equiv")?.toLowerCase() === "content-security-policy" &&
          deniesConnections(attrs.get("content") ?? "")) return true;
    } else if (name === "link") {
      continue;
    } else if (name === "script" && !next[3] && attrs.get("type") === "application/json") {
      if (!consume(/[^<]*<\/script[\t\n\f\r ]*>/iy)) return false;
    } else if ((name === "title" || name === "style") && !next[3]) {
      if (!consume(name === "title" ? /[^<]*<\/title[\t\n\f\r ]*>/iy : /[^<]*<\/style[\t\n\f\r ]*>/iy)) return false;
    } else {
      return false;
    }
  }
}

function checkHtml(kind: BundleKind, html: string): void {
  let mountCount = 0;
  let templateDepth = 0;
  // Consume comments and raw-text elements before matching markup inside them.
  const tags = /<!--[\s\S]*?(?:-->|$)|<(script|style|title|textarea|xmp|iframe|noembed|noframes|noscript)(?=[\s/>])((?:[^"'<>]|"[^"]*"|'[^']*')*)>(?:[\s\S]*?<\/\1\s*>|[\s\S]*$)|<(\/?[a-z][\w:-]*)(?=[\s/>])((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi;
  for (const [, rawName, rawSource, name, source] of html.matchAll(tags)) {
    const tag = (rawName ?? name)?.toLowerCase();
    if (tag === "/template" && templateDepth > 0) templateDepth--;
    const inTemplate = templateDepth > 0;
    if (tag === "template") templateDepth++;
    if (inTemplate || !tag || tag.startsWith("/")) continue;
    const id = attributes(rawSource ?? source).get("id");
    if (id?.includes("&")) throw new Error("Unexpected bundle mount");
    if (tag === "div" && id === mounts[kind]) mountCount++;
    else if (Object.values(mounts).some(mount => mount === id)) {
      throw new Error("Unexpected bundle mount");
    }
  }
  if (mountCount !== 1) throw new Error("Expected exactly one bundle mount");
  if (kind === "preview" && !hasEarlyPolicy(html)) throw new Error("Missing preview connection policy");
}

export function checkBundle(kind: BundleKind, html: string, scripts: readonly string[]): void {
  checkHtml(kind, html);
  const entry = scripts[0];
  if (!entry?.trim()) throw new Error("Missing bundle entry");
  if (kind === "preview" && !previewMarkers.every(marker => entry.includes(marker))) {
    throw new Error("Missing preview entry markers");
  }
  if (kind === "console" && ![consoleApi, consoleLogin, consoleLogout].every(marker => marker.test(entry))) {
    throw new Error("Missing console entry markers");
  }
  if (kind === "personal" && !trust.test(entry)) throw new Error("Missing personal entry marker");

  for (const source of [html, ...scripts]) {
    if (kind !== "preview" &&
        [...previewMarkers, mounts.preview].some(marker => source.includes(marker))) {
      throw new Error("Unexpected preview marker");
    }
    if (kind === "personal" && /\brete-management\b/.test(source)) {
      throw new Error("Unexpected management mount marker");
    }
    if (kind !== "console" && (login.test(source) || logout.test(source))) {
      throw new Error("Unexpected organization authentication marker");
    }
    if ((kind === "preview" && management.test(source)) ||
        (kind === "personal" && source.replaceAll(trustGlobal, "$1$1").includes("/api/management"))) {
      throw new Error("Unexpected management API marker");
    }
  }
}
