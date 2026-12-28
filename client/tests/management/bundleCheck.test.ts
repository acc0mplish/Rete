import assert from "node:assert/strict";
import { test } from "node:test";

import { checkBundle, type BundleKind } from "./preview/bundleCheck.ts";

const previewPolicy = "default-src 'self'; connect-src 'none'; object-src 'none'";
const trustPath = "/api/management/trust";
const bundles = {
  preview: {
    mount: "rete-management-preview",
    markers: ["시험 데이터", "서울 운영센터", "rete-ms-scenarios"],
  },
  console: {
    mount: "rete-management",
    markers: ["/api/management", "/auth/login", "/auth/logout"],
  },
  personal: {
    mount: "root",
    markers: [trustPath],
  },
} satisfies Record<BundleKind, { mount: string; markers: readonly string[] }>;
const kinds = ["preview", "console", "personal"] as const;

function policyMeta(policy: string): string {
  return `<meta http-equiv="Content-Security-Policy" content="${policy}">`;
}

function html(
  kind: BundleKind,
  head = kind === "preview" ? policyMeta(previewPolicy) : "",
  mount = `<div id="${bundles[kind].mount}"></div>`,
): string {
  const assetBase = kind === "console" ? "/" : "./";
  return `<!doctype html>
<html><head>${head}
<script type="module" crossorigin src="${assetBase}assets/index-abcd.js"></script>
</head><body>${mount}</body></html>`;
}

function script(markers: readonly string[]): string {
  return `globalThis.bundleMarkers = ${JSON.stringify(markers)};`;
}

for (const kind of kinds) {
  const { mount, markers } = bundles[kind];
  const entry = script(markers);

  test(`${kind} accepts the expected mount and entry markers`, () => {
    assert.doesNotThrow(() => checkBundle(kind, html(kind), [entry, "export {};"]));
  });

  test(`${kind} requires an exact div mount`, () => {
    for (const invalidMount of [
      `<main id="${mount}"></main>`,
      `<div id="${mount}-other"></div>`,
      `<div data-id="${mount}"></div>`,
    ]) {
      assert.throws(() => checkBundle(kind, html(kind, undefined, invalidMount), [entry]));
    }
  });

  test(`${kind} rejects a duplicate mount before the valid div`, () => {
    const valid = `<div id="${mount}"></div>`;
    const encoded = `&#${mount.charCodeAt(0)};${mount.slice(1)}`;
    for (const duplicate of [
      `<main id="${mount}"></main>`,
      `<script id="${mount}"></script>`,
      `<div id="${encoded}"></div>`,
    ]) {
      assert.throws(() => checkBundle(kind, html(kind, undefined, duplicate + valid), [entry]),
        /Unexpected bundle mount/);
    }
  });

  for (const marker of markers) {
    const incompleteEntry = script(markers.filter((value) => value !== marker));
    test(`${kind} requires ${marker} in the entry script`, () => {
      assert.throws(() => checkBundle(kind, html(kind), [incompleteEntry, script([marker])]));
    });
  }
}

test("preview requires connect-src 'none' in a CSP meta tag", () => {
  const entry = script(bundles.preview.markers);
  for (const head of [
    "",
    policyMeta("default-src 'none'"),
    policyMeta("default-src 'self'; connect-src 'self'"),
    policyMeta("connect-src 'none' https://example.org"),
    policyMeta("connect-src&#32;*; connect-src 'none'"),
    `<meta name="Content-Security-Policy" content="${previewPolicy}">`,
    `<!-- ${policyMeta(previewPolicy)} -->`,
  ]) {
    assert.throws(() => checkBundle("preview", html("preview", head), [entry]));
  }
});

test("preview requires CSP in an explicit head before executable scripts", () => {
  const entry = script(bundles.preview.markers);
  const policy = policyMeta(previewPolicy);
  for (const document of [
    html("preview", "").replace("<body>", `<body>${policy}`),
    html("preview").replace("<head>", ""),
    html("preview", `<script>run()</script>${policy}`),
    html("preview", "").replace("</head>", `${policy}</head>`),
  ]) {
    assert.throws(() => checkBundle("preview", document, [entry]), /Missing preview connection policy/);
  }
  const data = '<script type="application/json">{}</script>';
  assert.doesNotThrow(() => checkBundle("preview", html("preview", data + policy), [entry]));
});

test("preview accepts Vite metadata but rejects implicit head termination and malformed markup", () => {
  const entry = script(bundles.preview.markers);
  const document = html("preview").replace("<html>", '<html lang="ko">');
  const check = (prefix: string) => checkBundle("preview", document.replace("<head>", prefix), [entry]);
  assert.doesNotThrow(() => check(`<head>
    <!-- metadata --> <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />`));
  for (const prefix of [
    "<head><p>", "<head><img>", "<head>plain text", "<head><body>",
    "<head><template></template>", "<head></head><head>", "<p><head>",
    "<head><", "<head><meta charset=>", "<head><!--><p>-->", "<head>\u00a0",
    '<head><meta charset="UTF-8" CHARSET="other">',
  ]) {
    assert.throws(() => check(prefix), /Missing preview connection policy/, prefix);
  }
});

test("console requires the exact management API literal even with the trust path", () => {
  for (const path of [trustPath, "/api/management/devices", "/api/management?query", "/prefix/api/management"]) {
    const entry = script([path, "/auth/login", "/auth/logout"]);
    assert.throws(() => checkBundle("console", html("console"), [entry]), /Missing console entry markers/);
  }
});

test("console requires exact quoted login and logout paths", () => {
  for (const path of ["/auth/login", "/auth/logout"]) {
    const rest = script(bundles.console.markers.filter(marker => marker !== path));
    for (const literal of [path, `'${path}"`, `"/prefix${path}"`, `"${path}/extra"`, `"${path}?query"`]) {
      assert.throws(() => checkBundle("console", html("console"), [rest + literal]), /Missing console entry markers/);
    }
  }
});

const forbidden = {
  preview: bundles.console.markers,
  console: [...bundles.preview.markers, bundles.preview.mount],
  personal: [...bundles.preview.markers, bundles.preview.mount, ...bundles.console.markers],
} satisfies Record<BundleKind, readonly string[]>;

for (const kind of kinds) {
  const entry = script(bundles[kind].markers);
  const head = kind === "preview" ? policyMeta(previewPolicy) : "";

  for (const marker of forbidden[kind]) {
    test(`${kind} rejects ${marker} in HTML, entry, and later chunks`, () => {
      const contaminated = script([marker]);
      assert.throws(() => checkBundle(kind, html(kind, `${head}<script>${contaminated}</script>`), [entry]));
      assert.throws(() => checkBundle(kind, html(kind), [script([...bundles[kind].markers, marker])]));
      assert.throws(() => checkBundle(kind, html(kind), [entry, "export {};", contaminated]));
    });
  }
}

test("personal rejects an additional organization mount", () => {
  const mounts = '<div id="root"></div><div id="rete-management"></div>';
  assert.throws(() => checkBundle("personal", html("personal", "", mounts), [script([trustPath])]));
});

test("personal only exempts the exact management trust path", () => {
  for (const quote of ["'", '"', "`"]) {
    assert.doesNotThrow(() => checkBundle("personal", html("personal"), [quote + trustPath + quote]));
  }
  assert.doesNotThrow(() => checkBundle("personal", html("personal"), [
    script([trustPath]),
    script([trustPath]),
  ]));
  for (const path of [
    `/prefix${trustPath}`, `https://example.org${trustPath}`, `${trustPath}/extra`,
    `${trustPath}ed`, `${trustPath}?query`, `${trustPath}#fragment`, "/api/management-extra",
  ]) {
    assert.throws(() => checkBundle("personal", html("personal"), [script([path])]), /Missing personal entry marker/);
    assert.throws(() => checkBundle("personal", html("personal"), [script([trustPath, path])]));
    assert.throws(() => checkBundle("personal", html("personal"), [script([trustPath]), script([path])]));
    assert.throws(() => checkBundle("personal", html("personal", `<link href="${path}">`), [script([trustPath])]),
      /Unexpected management API marker/);
  }
  for (const literal of [trustPath, `'${trustPath}"`, `'${trustPath}`, `${trustPath}'`]) {
    assert.throws(() => checkBundle("personal", html("personal"), [literal]), /Missing personal entry marker/);
    assert.throws(() => checkBundle("personal", html("personal"), [script([trustPath]), literal]),
      /Unexpected management API marker/);
  }
});
