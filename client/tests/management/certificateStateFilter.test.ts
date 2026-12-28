import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { CertificateStateFilter as FilterView } from "../../src/components/management/CertificateStateFilter.tsx";

let vite: ViteDevServer | undefined;
let CertificateStateFilter: typeof FilterView;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ CertificateStateFilter } = await vite.ssrLoadModule("/src/components/management/CertificateStateFilter.tsx"));
});

after(async () => { await vite?.close(); });

const values = ["expired", "soon", "later", "unknown", "missing"] as const;
type FilterValue = (typeof values)[number];

function render(value: FilterValue | null) {
  return renderToStaticMarkup(createElement(CertificateStateFilter, { value, onChange: () => {} }));
}

function options(html: string) {
  return [...html.matchAll(/<option\b([^>]*)>(.*?)<\/option>/gs)].map(([, attrs, label]) => ({
    value: attrs.match(/(?:^|\s)value="([^"]*)"/)?.[1] ?? "",
    selected: /(?:^|\s)selected(?:\s|=|$)/.test(attrs),
    label: label.replace(/<[^>]+>/g, "").trim(),
  }));
}

test("renders a default option and five certificate expiry states", () => {
  const parsed = options(render(null));
  assert.equal(parsed.length, 6);
  assert.equal(parsed[0].value, "");
  assert.equal(parsed[0].selected, true);
  assert.equal(parsed.filter((option) => option.selected).length, 1);
  assert.deepEqual(parsed.slice(1).map((option) => option.value), values);
  for (const option of parsed) assert.match(option.label, /[가-힣]/);
});

test("selects the current certificate expiry state", () => {
  for (const value of values) {
    const parsed = options(render(value));
    assert.equal(parsed.length, 6);
    const selected = parsed.filter((option) => option.selected);
    assert.equal(selected.length, 1);
    assert.equal(selected[0].value, value);
  }
});

test("labels the filter and connects it to a Korean description", () => {
  const html = render(null);
  const select = html.match(/<select\b([^>]*)>/);
  assert.ok(select);
  assert.match(select[1], /\bdata-testid="certificate-state-filter"/);
  assert.match(select[1], /\baria-label="보고 인증서 만료 상태"/);
  const describedBy = select[1].match(/\baria-describedby="([^"]+)"/)?.[1];
  assert.ok(describedBy);
  for (const id of describedBy.split(/\s+/)) {
    const description = html.match(new RegExp(`<([a-z]+)\\b[^>]*id="${id}"[^>]*>(.*?)<\\/\\1>`, "s"));
    assert.ok(description);
    assert.match(description[2].replace(/<[^>]+>/g, ""), /[가-힣]/);
  }
});
