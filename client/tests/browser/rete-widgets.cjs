"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "../..");
const ENTRY_ID = path.join(ROOT, "src/__rete_widgets_test__.tsx");
const ENTRY_SOURCE = `
import { createRoot } from "react-dom/client";
import { HomeWidgets } from "./components/HomeWidgets";
const host = <button type="button">host-action</button>;
const connect = <input aria-label="connect-field" />;
const history = <div data-testid="history">History</div>;
const mount = document.getElementById("root");
if (mount) createRoot(mount).render(<HomeWidgets host={host} connect={connect} history={history} lang="en" />);
`;

async function buildApp() {
  const { build } = await import("vite");
  const result = await build({
    configFile: false, root: ROOT, publicDir: false, logLevel: "silent",
    plugins: [{
      name: "rete-widgets-test-entry",
      enforce: "pre",
      resolveId: (id) => (id === ENTRY_ID ? ENTRY_ID : null),
      load: (id) => (id === ENTRY_ID ? ENTRY_SOURCE : null),
    }],
    esbuild: { jsx: "automatic" },
    build: { write: false, minify: false, cssCodeSplit: false, rollupOptions: { input: ENTRY_ID } },
  });
  const outputs = (Array.isArray(result) ? result : [result]).flatMap((item) => item.output);
  const entry = outputs.find((item) => item.type === "chunk" && item.isEntry);
  assert.ok(entry, "Vite did not emit an entry chunk");
  const files = new Map(outputs.map((item) => {
    if (item.type === "chunk") return [`/${item.fileName}`, { body: item.code, type: "text/javascript; charset=utf-8" }];
    const source = typeof item.source === "string" ? item.source : Buffer.from(item.source);
    return [`/${item.fileName}`, { body: source, type: item.fileName.endsWith(".css") ? "text/css; charset=utf-8" : "application/octet-stream" }];
  }));
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>rete</title></head><body><div id="root"></div><script type="module" src="/${entry.fileName}"></script></body></html>`;
  return { html, files };
}

async function main() {
  const { chromium } = require("playwright");
  const { html, files } = await buildApp();
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage();
    const origin = "http://rete.test";
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/" || url.pathname === "/index.html") return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html });
      const file = files.get(url.pathname);
      return file ? route.fulfill({ status: 200, contentType: file.type, body: file.body }) : route.abort();
    });
    await page.goto(`${origin}/`);
    const eq = async (value, expected) => assert.deepEqual(await value, expected);
    const host = page.getByRole("button", { name: "host-action" }), input = page.getByRole("textbox", { name: "connect-field" });
    const summary = page.locator("summary"), details = page.locator("details"), panel = page.locator(".rete-layout-panel");
    const swap = page.getByLabel("Swap host and connect"), showHistory = page.getByLabel("Show history");
    const cancel = page.getByRole("button", { name: "Cancel" }), apply = page.getByRole("button", { name: "Apply" });
    const retry = page.getByRole("button", { name: "Retry" }), hint = page.locator(".rete-layout-hint");
    const history = page.locator(".rete-history"), status = page.locator(".rete-layout-status");
    const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem("rete.home-layout.v1")));
    const swapped = () => page.locator(".rete-main-grid").evaluate((el) => el.classList.contains("swapped"));
    const sameForm = () => page.evaluate(() => {
      const h = [...document.querySelectorAll("button")].find((el) => el.textContent === "host-action"), i = document.querySelector('input[aria-label="connect-field"]');
      return h === window.__reteHost && i === window.__reteInput && i.value === "keep-me";
    });
    const open = async () => {
      if (!(await details.evaluate((el) => el.open))) await summary.click();
      await panel.waitFor();
    };
    await host.waitFor();
    await input.fill("keep-me");
    await host.evaluate((el) => { window.__reteHost = el; });
    await input.evaluate((el) => { window.__reteInput = el; });
    await open();
    await swap.check();
    await eq(swapped(), true); await eq(hint.count(), 1);
    await eq(sameForm(), true); await eq(stored(), null);
    await cancel.click();
    await eq(swap.isChecked(), false); await eq(swapped(), false);
    await eq(hint.count(), 0); await eq(cancel.isDisabled(), true);
    await eq(apply.isDisabled(), true); await eq(sameForm(), true);
    await swap.check();
    await swap.press("Escape");
    await eq(swap.isChecked(), false); await eq(swapped(), false);
    await eq(hint.count(), 0); await eq(details.evaluate((el) => el.open), true);
    await showHistory.uncheck();
    await eq(history.isVisible(), false);
    await summary.click();
    await history.waitFor({ state: "visible" });
    await eq(details.evaluate((el) => el.open), false);
    await open();
    await eq(showHistory.isChecked(), true); await eq(cancel.isDisabled(), true);
    await swap.check(); await showHistory.uncheck();
    await eq(swapped(), true); await eq(history.isVisible(), false); await eq(hint.count(), 1);
    await apply.click();
    await eq(stored(), { v: 1, swapped: true, showHistory: false });
    await eq(hint.count(), 0); await eq(apply.isDisabled(), true); await eq(sameForm(), true);
    await page.reload();
    await host.waitFor();
    await eq(swapped(), true); await eq(history.isVisible(), false);
    await open();
    await eq(swap.isChecked(), true); await eq(showHistory.isChecked(), false);
    await eq(apply.isDisabled(), true); await eq(status.count(), 0);
    await swap.uncheck();
    await page.evaluate(() => { Storage.prototype.setItem = () => { throw new Error("quota"); }; });
    await apply.click();
    await eq(status.textContent(), "Layout not saved"); await eq(retry.isVisible(), true);
    await eq(stored(), { v: 1, swapped: true, showHistory: false });
    await summary.click();
    await retry.waitFor({ state: "detached" });
    await eq(status.count(), 0); await eq(swapped(), true);
    await open();
    await eq(swap.isChecked(), true); await eq(showHistory.isChecked(), false);
    await eq(cancel.isDisabled(), true); await eq(apply.isDisabled(), true); await eq(retry.count(), 0);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
