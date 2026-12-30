#!/usr/bin/env node
"use strict";

/**
 * Browser smoke for the customer-facing /support/ and /customer/ routes and,
 * when APP_URL is supplied, the web app's simple/pro layout toggle.
 *
 * Required:
 *   BASE_URL   Origin (and optional base path) serving /support/ and /customer/.
 * Optional:
 *   APP_URL    Web app URL whose app-ui-mode-simple/pro controls are smoke-tested.
 *   OUTPUT_DIR Directory for full-page screenshots (default: test-results/rete-redesign-smoke).
 *
 * Run with: node tests/browser/rete-redesign-smoke.cjs
 */

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { chromium } = require("playwright");

const VIEWPORTS = [
  { name: "mobile", width: 390, height: 844 },
  { name: "desktop", width: 1440, height: 900 },
];

const CUSTOMER_ROUTES = [
  { name: "support", path: "support/", testId: "customer-support-portal" },
  { name: "customer", path: "customer/", testId: "customer-client-view" },
];

const UI_TIMEOUT_MS = 20_000;
const NAVIGATION_TIMEOUT_MS = 30_000;
const SCREENSHOT_OPTIONS = { fullPage: true, animations: "disabled" };

const SECRET_PARAM_KEY =
  /^(?:token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth(?:orization)?|session(?:[_-]?(?:id|token))?|code|support[_-]?code|pairing(?:[_-]?code)?|pin|otp|secret|key|api[_-]?key|password|passcode)$/i;
const SIX_DIGIT_CODE = /^\d{3}[-\s]?\d{3}$/;
const JWT_LIKE = /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?$/;
const HEX_TOKEN = /^[a-fA-F0-9]{32,}$/;

// A fresh route must not claim a live session before one is actually
// established. These patterns target explicit success/preview controls, not
// waiting/help copy such as "not connected" or "연결 대기".
const CONNECTED_SIGNALS = [
  {
    label: "connected status",
    pattern: /(?:상담원|원격|세션|지원)[^\n]{0,16}연결\s*(?:됨|되었습니다|됐습니다|완료|중(?![에]))/,
  },
  {
    label: "connected status",
    pattern: /^\s*(?:연결\s*(?:됨|되었습니다|됐습니다)|connected)(?=\s*(?:$|[.!·•|,]))/i,
  },
  { label: "live sync status", pattern: /실시간\s*(?:연동|연결)\s*됨/ },
  { label: "active session status", pattern: /지원\s*세션\s*활성(?!화)/ },
  {
    label: "connected status",
    pattern:
      /\b(?:agent|support|remote|session|connection)\s+(?:is\s+|has\s+been\s+|now\s+)?(?:connected|active|live)\b/i,
  },
  {
    label: "connected status",
    pattern:
      /\b(?:you(?:'re| are)|now)\s+connected\b|\bconnected\s+to\s+(?:an?\s+)?(?:agent|support|host|session)\b/i,
  },
  { label: "connected status", pattern: /(?:^|[·•|]\s*)connected\s*(?:$|[·•|])/i },
  { label: "hard-coded relay latency", pattern: /서울\s*릴레이\s*\(\s*\d+\s*ms\s*\)/ },
  {
    label: "preview connection control",
    pattern: /상담원\s*연결\s*미리보기|simulate\s+(?:an?\s+)?(?:agent|connection)/i,
  },
];

function errorText(error) {
  if (error && typeof error === "object" && "message" in error) return String(error.message);
  return String(error);
}

function oneLine(error, limit = 300) {
  return errorText(error).replace(/\s+/g, " ").trim().slice(0, limit);
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function ensureHttpUrl(raw, label) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${label} must be an absolute http(s) URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${label} must use http or https`);
  }
  return url;
}

function normalizeBaseUrl(raw) {
  const url = ensureHttpUrl(raw, "BASE_URL");
  if (url.search || url.hash) {
    throw new Error("BASE_URL must not contain a query string or hash");
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

function displayUrl(href) {
  try {
    const url = new URL(href);
    const pathname = url.pathname
      .split("/")
      .map((segment) => (SIX_DIGIT_CODE.test(safeDecode(segment)) ? ":code" : segment))
      .join("/");
    return `${url.origin}${pathname}${url.search ? "?…" : ""}${url.hash ? "#…" : ""}`;
  } catch {
    return "<invalid URL>";
  }
}

function fingerprint(value) {
  return createHash("sha256").update(String(value)).digest("hex").slice(0, 8);
}

function describeSecret(kind, value) {
  return `${kind} (#${fingerprint(value)})`;
}

function inspectUrlParams(params, where, findings) {
  for (const [rawKey, rawValue] of params) {
    const key = rawKey.trim();
    const value = rawValue.trim();
    if (SECRET_PARAM_KEY.test(key)) {
      findings.push(describeSecret(`${where} parameter "${key}"`, rawValue));
    } else if (SIX_DIGIT_CODE.test(value)) {
      findings.push(describeSecret(`6-digit value in ${where} parameter "${key}"`, rawValue));
    } else if (JWT_LIKE.test(value) || HEX_TOKEN.test(value)) {
      findings.push(describeSecret(`token-like value in ${where} parameter "${key}"`, rawValue));
    }
  }
}

function findUrlSecrets(href) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return [describeSecret("invalid URL", href)];
  }

  const findings = [];
  if (url.username || url.password) {
    findings.push(describeSecret("URL credentials", `${url.username}\0${url.password}`));
  }

  inspectUrlParams(url.searchParams, "query", findings);

  const hash = url.hash.replace(/^#/, "");
  if (hash) {
    const queryAt = hash.indexOf("?");
    const hashQuery = queryAt >= 0 ? hash.slice(queryAt + 1) : hash.replace(/^\/+/, "");
    inspectUrlParams(new URLSearchParams(hashQuery), "hash", findings);

    const hashPath = (queryAt >= 0 ? hash.slice(0, queryAt) : hash).split("/");
    for (const rawSegment of hashPath) {
      const segment = safeDecode(rawSegment);
      if (SIX_DIGIT_CODE.test(segment)) {
        findings.push(describeSecret("6-digit value in URL hash", segment));
      } else if (JWT_LIKE.test(segment)) {
        findings.push(describeSecret("token-like value in URL hash", segment));
      }
    }
  }

  for (const rawSegment of url.pathname.split("/")) {
    const segment = safeDecode(rawSegment);
    if (SIX_DIGIT_CODE.test(segment)) {
      findings.push(describeSecret("6-digit value in URL path", segment));
    } else if (JWT_LIKE.test(segment)) {
      findings.push(describeSecret("token-like value in URL path", segment));
    }
  }

  return Array.from(new Set(findings));
}

function assertNoNewSecrets(href, baselineFindings) {
  const known = new Set(baselineFindings);
  const added = findUrlSecrets(href).filter((finding) => !known.has(finding));
  if (added.length > 0) {
    throw new Error(`URL exposes ${added.join(", ")} (${displayUrl(href)})`);
  }
}

function connectedSignalsIn(text) {
  const hits = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+/g, " ").trim();
    if (!line) continue;

    // Waiting or instructional copy can mention connection without claiming it.
    if (
      /\b(?:not|isn't|aren't|never|until|when|once|after|before|if|whether)\b[^.!?;]{0,24}\b(?:connected|active)\b/i.test(
        line,
      )
    ) {
      continue;
    }
    if (/연결되지|미연결|연결\s*중(?:이|은)?\s*아니/.test(line)) continue;

    const match = CONNECTED_SIGNALS.find(({ pattern }) => pattern.test(line));
    if (match) hits.push(`${match.label}: "${line.slice(0, 120)}"`);
  }
  return hits;
}

async function assertNoSecretLinks(page) {
  const origin = new URL(page.url()).origin;
  const links = await page
    .locator("a[href]")
    .evaluateAll((nodes) => nodes.map((node) => node.href).filter(Boolean));

  for (const href of links) {
    let url;
    try {
      url = new URL(href);
    } catch {
      continue;
    }
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== origin) continue;
    const secrets = findUrlSecrets(href);
    if (secrets.length > 0) {
      throw new Error(`same-origin link exposes ${secrets.join(", ")} (${displayUrl(href)})`);
    }
  }
}

async function assertNoFakeConnectedState(page) {
  const text = await page.locator("body").innerText();
  const hits = connectedSignalsIn(text);
  if (hits.length > 0) {
    throw new Error(`unexpected connected claim before a real session: ${hits.slice(0, 3).join(" | ")}`);
  }
}

async function assertNoHorizontalOverflow(page) {
  const metrics = await page.evaluate(() => ({
    viewport: window.innerWidth,
    documentWidth: document.documentElement ? document.documentElement.scrollWidth : 0,
    bodyWidth: document.body ? document.body.scrollWidth : 0,
  }));
  const widest = Math.max(metrics.documentWidth, metrics.bodyWidth);
  if (widest > metrics.viewport + 1) {
    throw new Error(`content is ${widest}px wide in a ${metrics.viewport}px viewport`);
  }
}

function visibleLocator(page, testId) {
  return page.locator(`[data-testid="${testId}"]:visible`).first();
}

async function waitForTestId(page, testId, { hidden = false, timeout = UI_TIMEOUT_MS } = {}) {
  try {
    await page.waitForFunction(
      ({ id, expectHidden }) => {
        let visible = false;
        for (const node of document.querySelectorAll("[data-testid]")) {
          if (node.getAttribute("data-testid") !== id) continue;
          const style = window.getComputedStyle(node);
          const rect = node.getBoundingClientRect();
          if (
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            style.visibility !== "collapse" &&
            Number(style.opacity) !== 0 &&
            rect.width > 0 &&
            rect.height > 0
          ) {
            visible = true;
            break;
          }
        }
        return expectHidden ? !visible : visible;
      },
      { id: testId, expectHidden: hidden },
      { timeout },
    );
  } catch (error) {
    const detail = oneLine(error, 140);
    throw new Error(
      `[data-testid="${testId}"] remained ${hidden ? "visible" : "hidden"} after ${timeout}ms (${detail})`,
    );
  }
}

async function settle(page) {
  await page.waitForLoadState("networkidle", { timeout: 2_000 }).catch(() => {});
  await page.waitForTimeout(250);
}

async function readToggleState(page, testId) {
  const locator = visibleLocator(page, testId);
  for (const attr of ["aria-pressed", "aria-selected", "aria-checked"]) {
    const value = await locator.getAttribute(attr);
    if (value === "true" || value === "false") return { attr, active: value === "true" };
  }
  const dataState = await locator.getAttribute("data-state");
  if (dataState !== null) {
    if (/^(?:active|on|open|selected|checked)$/i.test(dataState)) {
      return { attr: "data-state", active: true };
    }
    if (/^(?:inactive|off|closed|unselected|unchecked)$/i.test(dataState)) {
      return { attr: "data-state", active: false };
    }
  }
  return null;
}

async function assertToggleSelection(page, activeTestId, inactiveTestId) {
  const active = await readToggleState(page, activeTestId);
  const inactive = await readToggleState(page, inactiveTestId);
  if (active && !active.active) {
    throw new Error(`[data-testid="${activeTestId}"] is not marked selected (${active.attr})`);
  }
  if (inactive && inactive.active) {
    throw new Error(`[data-testid="${inactiveTestId}"] is still marked selected (${inactive.attr})`);
  }
}

async function attempt(problems, label, fn) {
  try {
    await fn();
    return true;
  } catch (error) {
    problems.push(`${label}: ${oneLine(error)}`);
    return false;
  }
}

async function createTrackedPage(browser, viewport) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    locale: "ko-KR",
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(UI_TIMEOUT_MS);
    page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(errorText(error)));
    return { context, page, pageErrors };
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}

async function captureScreenshot(page, outputDir, fileName, problems) {
  const target = path.join(outputDir, fileName);
  const ok = await attempt(problems, `screenshot ${fileName}`, async () => {
    await page.screenshot({ ...SCREENSHOT_OPTIONS, path: target });
  });
  return { ok, target };
}

async function checkCustomerRoute({ browser, baseUrl, outputDir, route, viewport }) {
  const targetUrl = new URL(route.path, baseUrl).href;
  const { context, page, pageErrors } = await createTrackedPage(browser, viewport);
  const problems = [];
  let screenshotTaken = false;

  try {
    const loaded = await attempt(
      problems,
      `load ${displayUrl(targetUrl)}`,
      async () => {
        const response = await page.goto(targetUrl, {
          waitUntil: "domcontentloaded",
          timeout: NAVIGATION_TIMEOUT_MS,
        });
        if (response && !response.ok()) {
          throw new Error(`HTTP ${response.status()} at ${displayUrl(page.url())}`);
        }
      },
    );

    if (loaded) {
      const rootVisible = await attempt(
        problems,
        `visible [data-testid="${route.testId}"]`,
        () => waitForTestId(page, route.testId),
      );

      if (rootVisible) {
        await settle(page);
        await attempt(problems, "URL secrets", () => assertNoNewSecrets(page.url(), []));
        await attempt(problems, "URL secrets in links", () => assertNoSecretLinks(page));
        await attempt(problems, "fake connected success", () => assertNoFakeConnectedState(page));
        await attempt(problems, "horizontal overflow", () => assertNoHorizontalOverflow(page));
        await attempt(problems, "rendered content", async () => {
          const text = await visibleLocator(page, route.testId).innerText();
          if (!text.trim()) throw new Error(`[data-testid="${route.testId}"] has no visible text`);
        });
      }
    }

    const shot = await captureScreenshot(page, outputDir, `${route.name}-${viewport.width}.png`, problems);
    screenshotTaken = shot.ok;
  } finally {
    await page.waitForTimeout(100).catch(() => {});
    await context.close().catch(() => {});
  }

  for (const message of pageErrors) problems.push(`page error: ${oneLine(message)}`);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return { screenshotTaken, screenshot: `${route.name}-${viewport.width}.png` };
}

async function checkAppMode({ browser, appUrl, outputDir, viewport }) {
  const { context, page, pageErrors } = await createTrackedPage(browser, viewport);
  const problems = [];
  let simpleCaptured = false;
  let proCaptured = false;

  try {
    const loaded = await attempt(
      problems,
      `load ${displayUrl(appUrl)}`,
      async () => {
        const response = await page.goto(appUrl, {
          waitUntil: "domcontentloaded",
          timeout: NAVIGATION_TIMEOUT_MS,
        });
        if (response && !response.ok()) {
          throw new Error(`HTTP ${response.status()} at ${displayUrl(page.url())}`);
        }
      },
    );

    if (loaded) {
      const controlsReady = await attempt(problems, "app UI mode controls", async () => {
        await waitForTestId(page, "app-ui-mode-simple");
        await waitForTestId(page, "app-ui-mode-pro");
      });

      if (controlsReady) {
        await settle(page);
        const baselineSecrets = findUrlSecrets(page.url());
        await attempt(problems, "URL secrets", () => assertNoNewSecrets(page.url(), baselineSecrets));

        const simpleReady = await attempt(problems, "switch to simple app UI", async () => {
          const simpleButton = visibleLocator(page, "app-ui-mode-simple");
          const proButton = visibleLocator(page, "app-ui-mode-pro");
          if (!(await simpleButton.isEnabled())) throw new Error("app-ui-mode-simple is disabled");
          if (!(await proButton.isEnabled())) throw new Error("app-ui-mode-pro is disabled");

          await simpleButton.click();
          await waitForTestId(page, "simple-app-home");
          await settle(page);
          await assertToggleSelection(page, "app-ui-mode-simple", "app-ui-mode-pro");
          await assertNoNewSecrets(page.url(), baselineSecrets);
        });

        if (simpleReady) {
          simpleCaptured = (
            await captureScreenshot(page, outputDir, `app-simple-${viewport.width}.png`, problems)
          ).ok;

          const proReady = await attempt(problems, "switch to pro app UI", async () => {
            await visibleLocator(page, "app-ui-mode-pro").click();
            await waitForTestId(page, "simple-app-home", { hidden: true });
            await settle(page);
            await assertToggleSelection(page, "app-ui-mode-pro", "app-ui-mode-simple");
            await assertNoNewSecrets(page.url(), baselineSecrets);
          });

          if (proReady) {
            proCaptured = (
              await captureScreenshot(page, outputDir, `app-pro-${viewport.width}.png`, problems)
            ).ok;
          }
        }
      }
    }

    if (!simpleCaptured || !proCaptured) {
      await captureScreenshot(page, outputDir, `app-${viewport.width}.png`, problems);
    }
  } finally {
    await page.waitForTimeout(100).catch(() => {});
    await context.close().catch(() => {});
  }

  for (const message of pageErrors) problems.push(`page error: ${oneLine(message)}`);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return { screenshots: [`app-simple-${viewport.width}.png`, `app-pro-${viewport.width}.png`] };
}

async function main() {
  const rawBaseUrl = (process.env.BASE_URL || "").trim();
  if (!rawBaseUrl) {
    throw new Error(
      "BASE_URL is required, e.g. BASE_URL=http://127.0.0.1:4173 node tests/browser/rete-redesign-smoke.cjs",
    );
  }
  const baseUrl = normalizeBaseUrl(rawBaseUrl);

  const rawAppUrl = (process.env.APP_URL || "").trim();
  const appUrl = rawAppUrl ? ensureHttpUrl(rawAppUrl, "APP_URL").href : null;

  const rawOutputDir = (process.env.OUTPUT_DIR || "").trim();
  const outputDir = path.resolve(rawOutputDir || path.join("test-results", "rete-redesign-smoke"));
  fs.mkdirSync(outputDir, { recursive: true });

  console.log(`BASE_URL: ${displayUrl(baseUrl.href)}`);
  console.log(`APP_URL: ${appUrl ? displayUrl(appUrl) : "(not set; skipping web app mode checks)"}`);
  console.log(`OUTPUT_DIR: ${outputDir}`);

  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const failures = [];

  try {
    for (const viewport of VIEWPORTS) {
      for (const route of CUSTOMER_ROUTES) {
        const caseName = `${route.name} @ ${viewport.width}px`;
        try {
          const result = await checkCustomerRoute({
            browser,
            baseUrl,
            outputDir,
            route,
            viewport,
          });
          console.log(`PASS ${caseName} (${result.screenshot})`);
        } catch (error) {
          const message = errorText(error);
          failures.push({ caseName, message });
          console.error(`FAIL ${caseName}`);
          for (const line of message.split("\n")) console.error(`  ${line}`);
        }
      }

      if (appUrl) {
        const caseName = `app-mode @ ${viewport.width}px`;
        try {
          await checkAppMode({ browser, appUrl, outputDir, viewport });
          console.log(
            `PASS ${caseName} (app-simple-${viewport.width}.png, app-pro-${viewport.width}.png)`,
          );
        } catch (error) {
          const message = errorText(error);
          failures.push({ caseName, message });
          console.error(`FAIL ${caseName}`);
          for (const line of message.split("\n")) console.error(`  ${line}`);
        }
      } else {
        console.log(`SKIP app-mode @ ${viewport.width}px (APP_URL not set)`);
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} case(s) failed. Screenshots: ${outputDir}`);
    process.exitCode = 1;
  } else {
    console.log(`\nAll smoke checks passed. Screenshots: ${outputDir}`);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(errorText(error));
    process.exitCode = 1;
  });
}

module.exports = {
  connectedSignalsIn,
  findUrlSecrets,
  normalizeBaseUrl,
};
