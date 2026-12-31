import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// UI-176 (#27): the production web router must keep the personal console's /ws
// entry point and must not pull in the test-only organization fixture module.
// Future real organization routes are welcome; these tests only guard the
// fixture boundary and the existing personal WebSocket behavior.
const httpRs = readFileSync(new URL("../../web/src/http.rs", import.meta.url), "utf8");
const identityRs = readFileSync(new URL("../../web/src/identity.rs", import.meta.url), "utf8");
const webTs = readFileSync(new URL("../src/lib/backend/web.ts", import.meta.url), "utf8");

test("production web router serves the personal /ws route", () => {
  assert.match(httpRs, /\.route\(\s*"\/ws"\s*,/);
});

test("synthetic organization fixture module is compiled only for tests", () => {
  assert.match(identityRs, /#\[cfg\(all\(test, unix\)\)\]\s*mod browser_session_routes;/);
  assert.equal(identityRs.match(/\bmod browser_session_routes\b/g)?.length, 1);

  // The fixture module is not imported by the production router.
  assert.doesNotMatch(
    httpRs,
    /\bmod\s+browser_session_routes\b|\bbrowser_session_routes::|\buse\b[^;]*\bbrowser_session_routes\b/,
  );
});

test("personal web console keeps its same-origin WebSocket behavior", () => {
  assert.match(webTs, /new URL\("ws", location\.href\)/);
  assert.match(webTs, /url\.protocol = url\.protocol === "https:" \? "wss:" : "ws:"/);
  assert.match(webTs, /readonly kind = "web" as const/);
});
