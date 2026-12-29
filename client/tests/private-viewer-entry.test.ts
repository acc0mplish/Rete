import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PRIVATE_ENTRY_PATH,
  QR_QUIET_ZONE,
  canonicalOrigin,
  parsePrivateEntryPayload,
  qrGeometry,
  requestPrivateEntry,
} from "../src/lib/private-viewer-entry.ts";

const origin = "https://viewer.example:8443";

function matrix(side: number, dark: (x: number, y: number) => boolean): string[] {
  return Array.from({ length: side }, (_, y) =>
    Array.from({ length: side }, (_, x) => (dark(x, y) ? "1" : "0")).join(""));
}

const sample = () => matrix(21, (x, y) => (y === 0 && (x === 0 || x === 2)) || (y === 1 && x === 0));

function json(body: string, status = 200, contentType: string | null = "application/json"): Response {
  const headers = contentType === null ? {} : { "content-type": contentType };
  return new Response(body, { status, headers });
}

test("accepts only the exact canonical HTTPS current origin", () => {
  for (const value of [
    origin,
    "https://viewer.example",
    "https://viewer.example:8443",
    "https://127.0.0.1:8443",
    "https://[::1]:8443",
  ]) {
    assert.equal(canonicalOrigin(value, value), value, value);
  }
  for (const value of [
    "http://viewer.example:8443",
    "https://viewer.example:8443/",
    "https://viewer.example:8443/path",
    "https://viewer.example:8443?x=1",
    "https://viewer.example:8443#token",
    "https://user:pass@viewer.example:8443",
    "https://Viewer.Example:8443",
    "https://viewer.example:443",
    "https://viewer.example:08443",
    "https://viewer.example:0",
    "https://viewer.example.",
    "https://viewer.example:8443 ",
    " https://viewer.example:8443",
    "https://viewer.example:8443\n",
    "https://127.0.0.1.:8443",
  ]) {
    assert.equal(canonicalOrigin(value, value), null, JSON.stringify(value));
  }
  assert.equal(canonicalOrigin(origin, "https://viewer.example:9443"), null);
  assert.equal(canonicalOrigin("https://viewer.example:8443", origin), origin);
  assert.equal(canonicalOrigin(`${origin}/`, origin), null);
  assert.equal(canonicalOrigin("http://localhost:3000", "http://localhost:3000"), null);
  for (const value of [null, 7, {}, [`${origin}`]]) assert.equal(canonicalOrigin(value, origin), null);
});

test("validates standard QR sides from 21 to 177 in steps of four", () => {
  for (const side of [21, 25, 29, 33, 177]) {
    const rows = matrix(side, (x, y) => (x + y) % 2 === 0);
    const entry = parsePrivateEntryPayload({ origin, rows }, origin);
    assert.ok(entry, `side ${side}`);
    assert.deepEqual(entry, { origin, rows });
    assert.notEqual(entry.rows, rows);
    assert.ok(Object.isFrozen(entry) && Object.isFrozen(entry.rows));
  }
  for (const side of [17, 20, 22, 23, 28, 30, 178, 181]) {
    const rows = matrix(side, (x, y) => (x === 0 && y === 0) || (x === 1 && y === 1));
    assert.equal(parsePrivateEntryPayload({ origin, rows }, origin), null, `side ${side}`);
  }
});

test("rejects malformed rows, characters, shapes, and empty or full matrices", () => {
  const rows = sample();
  assert.deepEqual(parsePrivateEntryPayload({ origin, rows }, origin)?.rows, rows);
  const longRow = sample(); longRow[20] += "0";
  const shortRow = sample(); shortRow[3] = shortRow[3].slice(1);
  const badChar = sample(); badChar[4] = `2${badChar[4].slice(1)}`;
  const letter = sample(); letter[5] = `O${letter[5].slice(1)}`;
  const wide = sample(); wide[6] = `１${wide[6].slice(1)}`;
  for (const bad of [shortRow, longRow, badChar, letter, wide]) {
    assert.equal(parsePrivateEntryPayload({ origin, rows: bad }, origin), null);
  }
  assert.equal(parsePrivateEntryPayload({ origin, rows: [] }, origin), null);
  assert.equal(parsePrivateEntryPayload({ origin, rows: [...sample(), "0".repeat(21)] }, origin), null);
  assert.equal(parsePrivateEntryPayload({ origin, rows: matrix(21, () => false) }, origin), null);
  assert.equal(parsePrivateEntryPayload({ origin, rows: matrix(21, () => true) }, origin), null);
  assert.equal(parsePrivateEntryPayload({ origin, rows: sample().map((row) => row.length) }, origin), null);
  assert.equal(parsePrivateEntryPayload({ origin, rows: new Array(21) }, origin), null);
});

test("accepts only exact unmodified fields and blocks mismatched or padded origins", () => {
  const rows = sample();
  assert.deepEqual(parsePrivateEntryPayload({ origin, rows }, origin), { origin, rows });
  assert.deepEqual(parsePrivateEntryPayload(JSON.parse(JSON.stringify({ origin, rows })), origin), { origin, rows });
  for (const bad of [
    null, [], "value", 42, true,
    { origin, rows: sample(), token: "synthetic" },
    { origin, rows: sample(), ["__proto__"]: { token: "synthetic" } },
    { origin, matrix: rows },
    { origin },
    { rows: sample() },
    { origin, rows: sample(), extra: undefined },
  ]) {
    assert.equal(parsePrivateEntryPayload(bad, origin), null, JSON.stringify(bad));
  }
  assert.equal(parsePrivateEntryPayload({ origin: `${origin}/`, rows: sample() }, origin), null);
  assert.equal(parsePrivateEntryPayload({ origin: "https://other.example", rows: sample() }, origin), null);
  const ownProto = JSON.parse(`{"origin":${JSON.stringify(origin)},"rows":${JSON.stringify(rows)},"__proto__":{"token":"x"}}`);
  assert.equal(parsePrivateEntryPayload(ownProto, origin), null);
});

test("renders a four-module quiet zone around the unmodified matrix", () => {
  assert.equal(QR_QUIET_ZONE, 4);
  const geometry = qrGeometry(sample());
  assert.equal(geometry.side, 21);
  assert.equal(geometry.extent, 29);
  assert.equal(geometry.viewBox, "-4 -4 29 29");
  assert.equal(geometry.path, "M0 0h1v1h-1zM2 0h1v1h-1zM0 1h1v1h-1z");
  assert.ok(!geometry.path.includes("M4 4"), "quiet zone must not be baked into the data path");
  assert.ok(Object.isFrozen(geometry));
});

test("requests the same-origin endpoint with no cache, redirects, or manual credentials", async () => {
  const controller = new AbortController();
  let seen: { url: string; init: RequestInit | undefined } | undefined;
  const request = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen = { url: String(input), init };
    return json(JSON.stringify({ origin, rows: sample() }));
  }) as unknown as typeof fetch;
  const result = await requestPrivateEntry(controller.signal, origin, request);
  assert.equal(result.ok, true);
  assert.equal(seen?.url, PRIVATE_ENTRY_PATH);
  assert.equal(seen?.url, "/api/management/private-entry");
  const init = seen?.init;
  assert.equal(init?.method, "GET");
  assert.equal(init?.mode, "same-origin");
  assert.equal(init?.credentials, "same-origin");
  assert.equal(init?.cache, "no-store");
  assert.equal(init?.redirect, "error");
  assert.equal(init?.referrerPolicy, "no-referrer");
  assert.equal(init?.signal, controller.signal);
  assert.equal(init?.body, undefined);
  const headers = new Headers(init?.headers);
  assert.equal(headers.get("accept"), "application/json");
  assert.equal(headers.get("authorization"), null);
  assert.equal(headers.get("cookie"), null);
});

test("maps failures without echoing response bodies or secrets", async () => {
  const cases: readonly [Response, string][] = [
    [json("", 404), "unavailable"],
    [json("", 401), "auth"],
    [json("", 403), "forbidden"],
    [json("synthetic-secret", 500), "server"],
    [json(JSON.stringify({ origin, rows: sample() }), 200, "text/plain"), "invalid"],
    [json("{", 200), "invalid"],
    [json(JSON.stringify({ origin: "https://evil.example/?token=synthetic", rows: sample() }), 200), "invalid"],
    [json(JSON.stringify({ origin, rows: sample(), token: "synthetic" }), 200), "invalid"],
  ];
  for (const [response, reason] of cases) {
    const controller = new AbortController();
    const request = (async () => response) as unknown as typeof fetch;
    const result = await requestPrivateEntry(controller.signal, origin, request);
    assert.deepEqual(result, { ok: false, reason });
    assert.ok(!JSON.stringify(result).includes("synthetic"));
  }
  const failed = (async () => { throw new Error("synthetic-secret"); }) as unknown as typeof fetch;
  assert.deepEqual(
    await requestPrivateEntry(new AbortController().signal, origin, failed),
    { ok: false, reason: "network" },
  );
});
