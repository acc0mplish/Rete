'use strict';

const assert = require('node:assert/strict');
const { chromium } = require('playwright');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const STORAGE_KEY = 'rete.ui.appearance.v1';
const COMPACT_DENSITY = 'compact';
const STEP_TIMEOUT = 10000;

const LOCALES = [
  { code: 'ko-KR', compactLabel: '촘촘하게' },
  { code: 'en-US', compactLabel: 'Compact' },
];

const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 1440, height: 900 },
];

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function isLocalRequest(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return true;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return true;
  }
  return LOCAL_HOSTNAMES.has(url.hostname);
}

async function readDensity(page) {
  return page.evaluate(() => document.documentElement.getAttribute('data-density'));
}

async function waitForDensity(page, expected, message) {
  try {
    await page.waitForFunction(
      (value) => document.documentElement.getAttribute('data-density') === value,
      expected,
      { timeout: STEP_TIMEOUT },
    );
  } catch (error) {
    const actual = await readDensity(page).catch(() => '<unavailable>');
    throw new Error(`${message} (expected "${expected}", got "${actual}")`, { cause: error });
  }
  assert.equal(await readDensity(page), expected, message);
}

async function openAppearanceSettings(page, compactLabel) {
  const radio = page.getByRole('radio', { name: compactLabel }).first();
  if (await radio.isVisible().catch(() => false)) {
    return radio;
  }
  const opener = page.locator('.rete-side-settings:visible').first();
  await opener.waitFor({ state: 'visible', timeout: STEP_TIMEOUT });
  await opener.click();
  await radio.waitFor({ state: 'visible', timeout: STEP_TIMEOUT });
  return radio;
}

async function isRadioChecked(radio) {
  return radio
    .evaluate((element) => {
      if (element instanceof HTMLInputElement) {
        return element.checked;
      }
      return (
        element.getAttribute('aria-checked') === 'true' ||
        element.getAttribute('data-state') === 'checked' ||
        element.hasAttribute('data-checked')
      );
    })
    .catch(() => false);
}

async function selectDifferentDensity(page, compactRadio) {
  const scopes = [
    compactRadio.locator(
      'xpath=ancestor::*[self::fieldset or @role="radiogroup" or @role="group"][1]',
    ),
    compactRadio.locator('xpath=ancestor::*[.//*[@data-testid="appearance-apply"]][1]'),
  ];
  for (const scope of scopes) {
    if ((await scope.count()) === 0) {
      continue;
    }
    const radios = scope.getByRole('radio');
    const count = await radios.count();
    if (count < 2) {
      continue;
    }
    for (let index = 0; index < count; index += 1) {
      const candidate = radios.nth(index);
      if (!(await candidate.isVisible().catch(() => false))) {
        continue;
      }
      if (await isRadioChecked(candidate)) {
        continue;
      }
      await candidate.click();
      return true;
    }
  }
  return false;
}

async function installStorageFailure(page, key) {
  await page.evaluate((storageKey) => {
    const originalSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function setItem(name, value) {
      if (name === storageKey) {
        throw new DOMException('Simulated storage failure', 'QuotaExceededError');
      }
      return originalSetItem.call(this, name, value);
    };
  }, key);
}

async function visibleAlertTexts(page) {
  const alerts = page.getByRole('alert');
  const count = await alerts.count();
  const texts = [];
  for (let index = 0; index < count; index += 1) {
    const alert = alerts.nth(index);
    if (await alert.isVisible().catch(() => false)) {
      texts.push((await alert.innerText().catch(() => '')).trim());
    }
  }
  return texts;
}

async function waitForNewAlert(page, baselineAlerts, dialogs) {
  const deadline = Date.now() + STEP_TIMEOUT;
  while (Date.now() < deadline) {
    if (dialogs.length > 0) {
      return { type: 'dialog', text: dialogs[dialogs.length - 1] };
    }
    const alerts = await visibleAlertTexts(page);
    if (alerts.length > baselineAlerts.length) {
      return { type: 'role', text: alerts[alerts.length - 1] };
    }
    await page.waitForTimeout(50);
  }
  throw new Error('Expected an alert after the simulated storage failure');
}

async function readStoredAppearance(page) {
  return page.evaluate((key) => {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  }, STORAGE_KEY);
}

async function runScenario(browser, locale, viewport) {
  const context = await browser.newContext({
    locale: locale.code,
    viewport,
    serviceWorkers: 'block',
  });
  try {
    await context.route('**/*', async (route) => {
      if (!isLocalRequest(route.request().url())) {
        await route.abort();
        return;
      }
      await route.continue();
    });

    const page = await context.newPage();
    page.setDefaultTimeout(STEP_TIMEOUT);
    page.setDefaultNavigationTimeout(STEP_TIMEOUT * 2);

    await page.goto(BASE_URL, { waitUntil: 'load' });
    await page
      .locator('html[data-density]')
      .waitFor({ state: 'attached', timeout: STEP_TIMEOUT });

    const initialDensity = await readDensity(page);
    assert.ok(initialDensity, 'html[data-density] must be present on initial load');
    assert.notEqual(initialDensity, COMPACT_DENSITY, 'Initial density must not be compact');

    let compactRadio = await openAppearanceSettings(page, locale.compactLabel);
    await compactRadio.click();
    await waitForDensity(page, COMPACT_DENSITY, 'Selecting the compact radio should preview compact density');

    await page.getByTestId('appearance-cancel').click();
    await waitForDensity(page, initialDensity, 'Cancel should restore the initial density');

    compactRadio = await openAppearanceSettings(page, locale.compactLabel);
    await compactRadio.click();
    await waitForDensity(page, COMPACT_DENSITY, 'Compact preview should be active before apply');
    await page.getByTestId('appearance-apply').click();
    await waitForDensity(page, COMPACT_DENSITY, 'Apply should keep compact density');

    await page.waitForFunction(
      (key) => window.localStorage.getItem(key) !== null,
      STORAGE_KEY,
      { timeout: STEP_TIMEOUT },
    );
    const storedAfterApply = await readStoredAppearance(page);
    assert.notEqual(storedAfterApply, null, `Apply should write ${STORAGE_KEY}`);

    await page.reload({ waitUntil: 'load' });
    await waitForDensity(page, COMPACT_DENSITY, 'Applied compact density should persist after reload');
    const storedBeforeFailure = await readStoredAppearance(page);
    assert.equal(storedBeforeFailure, storedAfterApply, 'Reload should preserve the stored appearance');

    compactRadio = await openAppearanceSettings(page, locale.compactLabel);
    const switched = await selectDifferentDensity(page, compactRadio);
    if (!switched) {
      await compactRadio.click();
    }

    await installStorageFailure(page, STORAGE_KEY);
    const baselineAlerts = await visibleAlertTexts(page);
    const dialogs = [];
    page.on('dialog', (dialog) => {
      if (dialog.type() === 'alert') {
        dialogs.push(dialog.message());
      }
      dialog.accept().catch(() => {});
    });

    await page.getByTestId('appearance-apply').click();
    await waitForNewAlert(page, baselineAlerts, dialogs);

    await page.getByTestId('appearance-cancel').click();
    await waitForDensity(
      page,
      COMPACT_DENSITY,
      'Cancel after a failed apply should restore the prior applied density',
    );
    const storedAfterFailure = await readStoredAppearance(page);
    assert.equal(
      storedAfterFailure,
      storedBeforeFailure,
      'Failed apply must not overwrite the stored appearance',
    );

    await page.reload({ waitUntil: 'load' });
    await waitForDensity(
      page,
      COMPACT_DENSITY,
      'Reload after a failed apply should keep the prior stored density',
    );
  } finally {
    await context.close();
  }
}

async function main() {
  let base;
  try {
    base = new URL(BASE_URL);
  } catch {
    throw new Error(`BASE_URL must be a valid localhost URL, got ${BASE_URL}`);
  }
  assert.ok(
    LOCAL_HOSTNAMES.has(base.hostname),
    `BASE_URL must point to localhost, got ${BASE_URL}`,
  );

  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    for (const locale of LOCALES) {
      for (const viewport of VIEWPORTS) {
        await runScenario(browser, locale, viewport);
        console.log(`PASS ${locale.code} ${viewport.width}x${viewport.height}`);
      }
    }
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
