import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkBundle } from "./bundleCheck.ts";
import type { BundleKind } from "./bundleCheck.ts";

const kinds: readonly BundleKind[] = ["preview", "console", "personal"];
const rawText = new Set(["script", "style", "title", "textarea", "xmp", "iframe", "noembed", "noframes", "noscript"]);

function moduleEntry(html: string): string {
  const tags = /<!--[\s\S]*?(?:-->|$)|<![^>]*>|<(\/?)([a-z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^"'<>])*)>/gi;
  const sources: string[] = [];
  let templateDepth = 0;

  for (let tag = tags.exec(html); tag; tag = tags.exec(html)) {
    const [, closing, name, attributes] = tag;
    if (!name) continue;

    const element = name.toLowerCase();
    if (element === "template") {
      templateDepth = Math.max(0, templateDepth + (closing ? -1 : 1));
    }
    if (closing) continue;
    if (element === "plaintext") break;

    if (rawText.has(element)) {
      const end = new RegExp(`</${element}(?=[\\s/>])[^>]*>`, "gi");
      end.lastIndex = tags.lastIndex;
      if (!end.exec(html)) throw new Error("Unclosed raw-text element");
      tags.lastIndex = end.lastIndex;
    }
    if (templateDepth > 0 || (element !== "script" && element !== "base")) continue;

    // Vite emits literal script attributes. Never interpret them differently from the browser.
    if (element === "script" && attributes.includes("&")) {
      throw new Error("Unexpected character reference in script attributes");
    }
    const values = new Map<string, string>();
    const attribute = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g;
    for (const [, key, doubleQuoted, singleQuoted, unquoted] of attributes.matchAll(attribute)) {
      const normalized = key.toLowerCase();
      if (!values.has(normalized)) {
        values.set(normalized, doubleQuoted ?? singleQuoted ?? unquoted ?? "");
      }
    }
    if (element === "base" && values.has("href")) {
      throw new Error("Unexpected document base");
    }
    const source = values.get("src");
    if (element === "script" && source !== undefined) {
      if (values.get("type")?.toLowerCase() !== "module") {
        throw new Error("Unexpected external script");
      }
      sources.push(source);
    }
  }

  if (sources.length !== 1) throw new Error("Expected one external module entry");
  const entry = sources[0].replace(/^(?:\.\/|\/)/, "");
  if (!/^[\w.-]+(?:\/[\w.-]+)*\.(?:m?js)$/i.test(entry) ||
      entry.split("/").some((part) => part === "." || part === "..")) {
    throw new Error("Invalid local module entry");
  }
  return entry;
}

function collectFiles(directory: string, prefix: string, files: Set<string>): void {
  for (const name of readdirSync(directory)) {
    const absolute = join(directory, name);
    const relative = prefix + name;
    const stat = lstatSync(absolute);
    if (stat.isDirectory()) {
      collectFiles(absolute, relative + "/", files);
    } else if (stat.isFile()) {
      files.add(relative);
    } else {
      throw new Error("Unexpected bundle file type");
    }
  }
}

export function checkBundles(roots: readonly string[]): void {
  if (roots.length !== kinds.length) throw new Error("Expected three bundle roots");

  const directories = roots.map((root) => {
    if (!root) throw new Error("Missing bundle root");
    const directory = resolve(root);
    if (!lstatSync(directory).isDirectory()) throw new Error("Invalid bundle root");
    return realpathSync(directory);
  });
  if (new Set(directories).size !== kinds.length) throw new Error("Duplicate bundle root");

  for (const [index, kind] of kinds.entries()) {
    const directory = directories[index];
    const files = new Set<string>();
    collectFiles(directory, "", files);
    if (!files.delete("index.html")) throw new Error("Missing bundle index");

    const html = readFileSync(join(directory, "index.html"), "utf8");
    const entry = moduleEntry(html);
    if (!files.delete(entry)) throw new Error("Missing module entry");

    const primary = readFileSync(join(directory, entry), "utf8");
    if (!primary.trim()) throw new Error("Empty module entry");

    const scripts = [primary];
    // Secondary HTML also participates in W1's forbidden-marker scan.
    for (const file of files) {
      if (/\.(?:m?js|html)$/i.test(file)) scripts.push(readFileSync(join(directory, file), "utf8"));
    }
    checkBundle(kind, html, scripts);
  }
}

if (import.meta.main) {
  try {
    checkBundles(process.argv.slice(2));
  } catch {
    process.stderr.write("Bundle isolation check failed\n");
    process.exitCode = 1;
  }
}
