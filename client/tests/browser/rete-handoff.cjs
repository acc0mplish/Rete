"use strict";

const assert = require("node:assert/strict");
const { chromium } = require("playwright");

const BASE_URL = process.env.BASE_URL;
assert.ok(BASE_URL, "BASE_URL is required");
const base = new URL(BASE_URL);
assert.ok(base.protocol === "http:" || base.protocol === "https:", "BASE_URL must be HTTP(S)");
const localHosts = new Set(["localhost", "127.0.0.1", "[::1]", "::1", "0.0.0.0"]);
assert.ok(localHosts.has(base.hostname), "BASE_URL must target localhost");

const PRIVATE_NAME = "Private Name ALPHA";
const PRIVATE_NOTE = "Private note OMEGA";
const PRIVATE_VALUES = [PRIVATE_NAME, PRIVATE_NOTE];
const FORBIDDEN_CODE_LABEL =
  /(?:지원\s*(?:코드|번호)|상담원\s*(?:코드|번호)|고객\s*지원\s*코드|Support\s*code|Agent\s*(?:code|number)|Ticket\s*(?:ID|number))/i;
const CASES = [
  { name: "ko-mobile", locale: "ko-KR", viewport: { width: 390, height: 844 }, mobile: true },
  { name: "ko-desktop", locale: "ko-KR", viewport: { width: 1440, height: 900 }, mobile: false },
  { name: "en-mobile", locale: "en-US", viewport: { width: 390, height: 844 }, mobile: true },
  { name: "en-desktop", locale: "en-US", viewport: { width: 1440, height: 900 }, mobile: false },
];

const urlFor = (path) => new URL(path, base).href;
const tid = (page, id) =>
  page.locator(`[data-testid="${id}"]:visible, #${id}:visible`).first();

async function visible(page, id) {
  const locator = tid(page, id);
  await locator.waitFor({ state: "visible", timeout: 15000 });
  return locator;
}

function isSelected(locator) {
  return locator.evaluate((el) => {
    const active = (node) => {
      if (!node) return false;
      for (const name of ["aria-selected", "aria-pressed", "aria-checked"]) {
        if (node.getAttribute(name) === "true") return true;
      }
      const current = node.getAttribute("aria-current");
      if (current && current !== "false") return true;
      if (["true", "selected", "active", "on", "checked"].includes(node.getAttribute("data-state"))) return true;
      if (node.getAttribute("data-selected") === "true" || node.getAttribute("data-active") === "true") return true;
      if ("checked" in node && node.checked === true) return true;
      return typeof node.className === "string" && /(^|\s)(selected|active|current)(\s|$)/i.test(node.className);
    };
    if (active(el)) return true;
    return !!el.querySelector(
      'input:checked, [aria-selected="true"], [aria-pressed="true"], [aria-checked="true"], ' +
        '[aria-current]:not([aria-current="false"]), [data-selected="true"], [data-active="true"], ' +
        '[data-state="active"], [data-state="selected"], [data-state="on"], [data-state="checked"]'
    );
  });
}

async function waitSelected(page, locator, expected, label) {
  const deadline = Date.now() + 10000;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await isSelected(locator);
      if (last === expected) return;
    } catch {
      // Retry while the UI rerenders.
    }
    await page.waitForTimeout(50);
  }
  throw new Error(`${label}: expected selected=${expected}, last=${last}`);
}

function readToggle(locator) {
  return locator.evaluate((el) => {
    const control =
      el.matches('input, [role="switch"], [role="checkbox"], [aria-checked], [aria-pressed]')
        ? el
        : el.querySelector('input, [role="switch"], [role="checkbox"], [aria-checked], [aria-pressed]') || el;
    const aria =
      control.getAttribute("aria-checked") ??
      el.getAttribute("aria-checked") ??
      control.getAttribute("aria-pressed") ??
      el.getAttribute("aria-pressed");
    if (aria !== null) return aria === "true";
    if ("checked" in control) return control.checked === true;
    const data =
      control.getAttribute("data-state") ??
      el.getAttribute("data-state") ??
      control.getAttribute("data-checked") ??
      el.getAttribute("data-checked");
    return ["on", "checked", "true"].includes(data);
  });
}

async function waitToggle(page, locator, expected, label) {
  const deadline = Date.now() + 10000;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await readToggle(locator);
      if (last === expected) return;
    } catch {
      // Retry while the UI rerenders.
    }
    await page.waitForTimeout(50);
  }
  throw new Error(`${label}: expected checked=${expected}, last=${last}`);
}

async function clickWithConfirm(page, locator, accept, label) {
  const dialogPromise = page.waitForEvent("dialog", { timeout: 10000 });
  const clickPromise = locator.click();
  try {
    const dialog = await dialogPromise;
    await (accept ? dialog.accept() : dialog.dismiss());
    await clickPromise;
    assert.equal(dialog.type(), "confirm", `${label}: expected window confirm dialog`);
    return dialog;
  } catch (error) {
    await clickPromise.catch(() => {});
    throw error;
  }
}

async function gotoAndWait(page, path, cardPrefix) {
  await page.goto(urlFor(path), { waitUntil: "domcontentloaded" });
  await page.locator(`[data-testid^="${cardPrefix}"]:visible`).first().waitFor({ state: "visible", timeout: 15000 });
}

async function assertNoPrivateData(page, context, requests, label) {
  const url = page.url();
  const storage = await page.evaluate(() => {
    const dump = (store) =>
      Object.fromEntries(Array.from({ length: store.length }, (_, i) => [store.key(i), store.getItem(store.key(i))]));
    return { local: dump(localStorage), session: dump(sessionStorage), cookie: document.cookie };
  });
  const cookies = await context.cookies();
  const storageJson = JSON.stringify(storage);
  const cookiesJson = JSON.stringify(cookies);
  const requestsJson = JSON.stringify(requests);
  for (const value of PRIVATE_VALUES) {
    const encoded = encodeURIComponent(value);
    assert.ok(
      !url.includes(value) && !url.includes(encoded),
      `${label}: private input remains in URL`,
    );
    assert.ok(!storageJson.includes(value), `${label}: private input found in storage`);
    assert.ok(!cookiesJson.includes(value), `${label}: private input found in cookies`);
    assert.ok(
      !requestsJson.includes(value) && !requestsJson.includes(encoded),
      `${label}: private input found in requests`,
    );
  }
}

async function assertNoCodeOrTicketIdUi(page, label) {
  assert.equal(
    await page.locator('[data-testid="customer-agent-code-input"]:visible').count(),
    0,
    `${label}: customer agent code input is still shown`,
  );
  assert.equal(
    await page.locator('input[name="agentCode"], input[name="agent-code"], input[name="supportCode"], input[name="support-code"]').count(),
    0,
    `${label}: a support code input remains in the form`,
  );
  assert.equal(
    await page.locator('[data-testid="customer-ticket-id"]:visible, [data-testid="support-ticket-id"]:visible').count(),
    0,
    `${label}: a visible ticket id element is rendered`,
  );
  const text = await page.locator("body").innerText();
  assert.doesNotMatch(text, FORBIDDEN_CODE_LABEL, `${label}: agent number/support code label is visible`);
  assert.doesNotMatch(
    text,
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
    `${label}: ticket UUID is visible`,
  );
}

async function assertHandoffPrivate(page, context, requests, label) {
  const finalUrl = new URL(page.url());
  assert.match(finalUrl.pathname, /\/customer\/?$/, `${label}: expected customer route`);
  assert.equal(finalUrl.search, "", `${label}: customer search was not cleaned`);
  assert.equal(finalUrl.hash, "", `${label}: customer hash was not cleaned`);
  assert.doesNotMatch(finalUrl.pathname + finalUrl.search + finalUrl.hash, /\d/, `${label}: digits remain in URL`);
  await assertNoPrivateData(page, context, requests, label);
}

async function runCase(browser, testCase) {
  const { name, locale, viewport, mobile } = testCase;
  const context = await browser.newContext({
    locale,
    viewport,
    isMobile: mobile,
    hasTouch: mobile,
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.setDefaultNavigationTimeout(20000);

  const pageErrors = [];
  const requests = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  context.on("request", (request) => {
    let postData = "";
    try {
      postData = request.postData() || "";
    } catch {
      // Ignore bodies that are not synchronously available.
    }
    requests.push({ url: request.url(), postData, headers: request.headers() });
  });

  await context.route("**/*", (route) => {
    const target = new URL(route.request().url());
    if (target.protocol !== "http:" && target.protocol !== "https:") return route.continue();
    if (localHosts.has(target.hostname)) return route.continue();
    return route.abort();
  });

  try {
    await page.goto(urlFor("/support/"), { waitUntil: "domcontentloaded" });
    const supportGrape = await visible(page, "fruit-card-grape");
    if (!(await isSelected(supportGrape))) await supportGrape.click();
    await waitSelected(page, supportGrape, true, `${name}: fruit-card-grape`);
    await assertNoCodeOrTicketIdUi(page, `${name}: support`);

    requests.length = 0;
    const nameInput = await visible(page, "customer-name-input");
    await nameInput.fill(PRIVATE_NAME);
    assert.equal(
      await nameInput.inputValue(),
      PRIVATE_NAME,
      `${name}: customer name input did not accept the private value`,
    );
    const noteInput = await visible(page, "customer-note-input");
    await noteInput.fill(PRIVATE_NOTE);
    assert.equal(
      await noteInput.inputValue(),
      PRIVATE_NOTE,
      `${name}: customer note input did not accept the private value`,
    );

    const supportPathBeforeDismiss = new URL(page.url()).pathname;
    await clickWithConfirm(
      page,
      await visible(page, "open-customer-client"),
      false,
      `${name}: dismiss unsaved-input confirm`,
    );
    assert.equal(
      await nameInput.inputValue(),
      PRIVATE_NAME,
      `${name}: dismissed confirm cleared the customer name input`,
    );
    assert.equal(
      await noteInput.inputValue(),
      PRIVATE_NOTE,
      `${name}: dismissed confirm cleared the customer note input`,
    );
    assert.equal(
      new URL(page.url()).pathname,
      supportPathBeforeDismiss,
      `${name}: dismissed confirm changed the support path`,
    );
    assert.match(
      new URL(page.url()).pathname,
      /\/support\/?$/,
      `${name}: dismissed confirm left the support route`,
    );

    await clickWithConfirm(
      page,
      await visible(page, "open-customer-client"),
      true,
      `${name}: accept unsaved-input confirm`,
    );
    await page.waitForFunction(() => /\/customer\/?$/.test(location.pathname), null, { timeout: 15000 });
    await page.waitForFunction(() => location.search === "" && location.hash === "", null, { timeout: 5000 });

    const clientGrape = await visible(page, "client-fruit-grape");
    await waitSelected(page, clientGrape, true, `${name}: client-fruit-grape`);
    await assertHandoffPrivate(page, context, requests, name);
    await assertNoCodeOrTicketIdUi(page, `${name}: customer`);

    const permission = await visible(page, "customer-perm-allowMouseKeyboard");
    if (await readToggle(permission)) {
      await permission.click();
      await waitToggle(page, permission, false, `${name}: permission toggle off`);
    }
    await permission.click();
    await waitToggle(page, permission, true, `${name}: permission toggle on`);

    await (await visible(page, "customer-perm-reset")).click();
    await waitToggle(page, permission, false, `${name}: permission reset button`);

    await permission.click();
    await waitToggle(page, permission, true, `${name}: permission toggle on again`);
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    await waitToggle(page, permission, false, `${name}: pagehide permission reset`);

    await permission.click();
    await waitToggle(page, permission, true, `${name}: permission toggle on before peach`);

    const clientPeach = await visible(page, "client-fruit-peach");
    await clientPeach.click();
    await waitSelected(page, clientPeach, true, `${name}: client-fruit-peach`);
    await waitSelected(page, clientGrape, false, `${name}: client-fruit-grape deselected`);
    await waitToggle(page, permission, false, `${name}: permission reset`);

    await (await visible(page, "customer-return-support")).click();
    await page.waitForFunction(() => /\/support\/?$/.test(location.pathname), null, { timeout: 15000 });
    const supportPeach = await visible(page, "fruit-card-peach");
    await waitSelected(page, supportPeach, true, `${name}: fruit-card-peach`);
    await assertNoPrivateData(page, context, requests, `${name}: after return`);
    await assertNoCodeOrTicketIdUi(page, `${name}: support after return`);
    const returnedName = await visible(page, "customer-name-input");
    assert.equal(await returnedName.inputValue(), "", `${name}: private name survived the handoff return`);
    const returnedNote = await visible(page, "customer-note-input");
    assert.equal(await returnedNote.inputValue(), "", `${name}: private note survived the handoff return`);

    await gotoAndWait(page, "/support/#%E0%A4%A", "fruit-card-");
    await gotoAndWait(page, "/customer/#%E0%A4%A", "client-fruit-");
    assert.deepEqual(pageErrors, [], `${name}: uncaught page errors (${pageErrors.join("; ")})`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    for (const testCase of CASES) {
      await runCase(browser, testCase);
      process.stdout.write(`PASS ${testCase.name}\n`);
    }
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
