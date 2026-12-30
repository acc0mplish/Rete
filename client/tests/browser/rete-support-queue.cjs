const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const path = require("node:path");

const root = path.resolve(__dirname, "../..");
process.env.VITE_RETE_REDESIGN = "1";

const entry = "virtual:rete-support-queue";
const fixtureFile = path.join(root, "src", "rete-support-queue-fixture.tsx");
const fixture = `import React from "react";import { createRoot } from "react-dom/client";import { SupportDashboard } from "./components/management/SupportDashboard";const root = createRoot(document.getElementById("root"));window.draw = scope => root.render(<SupportDashboard scopeRevision={scope} sessionRevision={"a".repeat(32)} />);window.draw("original");`;

const hex = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const cleanup = confirmed => Object.fromEntries(["input", "transfer", "grant"].map(key => [key, confirmed ? "confirmed" : "pending"]));
const row = (index, state, extra = {}) => ({ id: `case-${index}`, siteId: `site-${index}`, transport: "direct", revision: hex, state, canStop: state === "active", ...extra });
const items = [row(0, "active"), row(1, "pending", { reason: "awaiting-host", cleanup: cleanup(false) }), row(2, "unreached", { reason: "host-unavailable", cleanup: cleanup(false) }), row(3, "terminated", { reason: "confirmed", cleanup: cleanup(true) })];

async function expectCounts(page, expected) {
  for (const [filter, count] of Object.entries(expected)) {
    assert.equal(await page.getByTestId(`support-count-${filter}`).textContent(), String(count));
  }
}

async function testViewport(browser, width, html) {
  const page = await browser.newPage({ viewport: { width, height: 800 } });
  page.setDefaultTimeout(3000);
  try {
    let denied = false;
    let stops = 0;
    const scopes = [];
    const counts = { all: 4, active: 1, waiting: 2, terminated: 1 };
    const id = suffix => page.getByTestId(`support-${suffix}`);
    const rows = page.getByTestId("termination-session");
    const expectRows = async expected => assert.equal(await rows.count(), expected);
    const expectTarget = async open => {
      assert.equal(await id("stop-confirm").count(), open ? 1 : 0);
      assert.equal(await id("stop").count(), open ? 0 : 1);
    };
    await page.route("**/*", route => {
      const request = route.request();
      if (request.url().endsWith("/support-stop")) { stops += 1; return route.abort(); }
      if (request.url().endsWith("/support-list")) {
        const scopeRevision = request.headers()["x-rete-scope-revision"];
        scopes.push(scopeRevision);
        return route.fulfill({ status: denied ? 403 : 200, json: { scopeRevision, items } });
      }
      return route.fulfill({ contentType: "text/html", body: html });
    });
    await page.goto("http://127.0.0.1:18523/");
    await id("list").click();
    await rows.first().waitFor();
    await expectRows(4);
    await expectCounts(page, counts);
    assert.deepEqual(scopes, ["original"]);
    for (const [filter, expected] of [["active", 1], ["waiting", 2], ["terminated", 1], ["all", 4]]) {
      await id(`filter-${filter}`).click();
      await expectRows(expected);
    }
    await id("search").fill("CASE-2");
    await expectRows(1);
    assert.match(await rows.first().textContent(), /case-2/);
    await id("search").fill(" site-1 ");
    await expectRows(1);
    assert.match(await rows.first().textContent(), /site-1/);
    await id("filter-active").click();
    await expectRows(0);
    await expectCounts(page, counts);
    await page.getByText("English", { exact: true }).click();
    await page.getByText("No sessions match", { exact: false }).waitFor();
    await id("filter-all").click();
    await expectRows(1);
    await id("search").fill("case-3");
    await expectRows(1);
    await id("search").fill("bad-code");
    await expectRows(0);
    await page.getByText("No sessions match", { exact: false }).waitFor();
    await id("search").fill("");
    await expectRows(4);
    await id("stop").click();
    await id("stop-confirm").waitFor();
    await expectTarget(true);
    await id("filter-active").click();
    await expectRows(1);
    await expectTarget(false);
    assert.equal(stops, 0);
    await id("filter-all").click();
    await id("stop").click();
    await id("stop-confirm").waitFor();
    await id("search").fill("case-0");
    await expectRows(1);
    await expectTarget(false);
    assert.equal(stops, 0);
    await id("search").fill("");
    await id("filter-active").click();
    await id("stop").click();
    await id("stop-confirm").waitFor();
    await page.evaluate(() => window.draw("replacement"));
    await id("search").waitFor({ state: "hidden" });
    await expectRows(0);
    assert.equal(await id("stop-confirm").count(), 0);
    assert.equal(stops, 0);
    await id("list").click();
    await rows.first().waitFor();
    await expectRows(4);
    await expectCounts(page, counts);
    assert.equal(await id("filter-all").getAttribute("aria-pressed"), "true");
    assert.equal(await id("search").inputValue(), "");
    assert.equal(await id("stop-confirm").count(), 0);
    assert.deepEqual(scopes, ["original", "replacement"]);
    await id("stop").click();
    await id("stop-confirm").waitFor();
    denied = true;
    await id("list").click();
    await page.getByRole("alert").waitFor();
    assert.match(await page.getByRole("alert").textContent(), /access/i);
    await expectRows(0);
    assert.equal(await id("stop-confirm").count(), 0);
    assert.equal(await id("list").isDisabled(), true);
    assert.equal(stops, 0);
    console.log(`PASS ${width}: counts, filters, search, pending stop invalidation, scope change, 403, no stop calls`);
  } finally {
    await page.close();
  }
}

(async () => {
  const vite = await import(path.join(root, "node_modules/vite/dist/node/index.js"));
  const bundle = await vite.build({
    root, configFile: false, publicDir: false, logLevel: "error", oxc: { jsx: { runtime: "automatic" } },
    plugins: [{
      name: "rete-support-queue-fixture",
      resolveId: id => id === entry ? fixtureFile : undefined,
      load: id => id === fixtureFile ? fixture : undefined,
    }],
    build: { write: false, rollupOptions: { input: entry } },
  });
  const js = bundle.output.find(file => file.type === "chunk").code;
  const css = bundle.output.filter(file => file.fileName.endsWith(".css")).map(file => file.source).join("");
  const html = `<!doctype html><div id="root"></div><style>${css}</style><script type="module">${js}</script>`;
  const browser = await chromium.launch({ channel: "chrome" });
  try { for (const width of [320, 1440]) await testViewport(browser, width, html); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
