import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  applyOptions,
  defaultOptions,
  normalizeOptions,
  optionValues,
  type AppearanceOptions,
} from '../src/components/appearanceOptions.ts';

const fields = Object.keys(optionValues) as Array<keyof AppearanceOptions>;

function withDocument(value: unknown, run: () => void): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value });
  try {
    run();
  } finally {
    if (previous) {
      Object.defineProperty(globalThis, 'document', previous);
    } else {
      Reflect.deleteProperty(globalThis, 'document');
    }
  }
}

test('optionValues exposes the shared allowlist', () => {
  assert.deepEqual(optionValues, {
    brandTheme: ['klic', 'royal-blue', 'navy', 'emerald', 'violet', 'ocean'],
    surface: ['solid-glass', 'flat', 'glass', 'liquid-glass'],
    fontSans: ['pretendard', 'spoqa', 'wanted', 'suit', 'paperlogy', 'noto'],
    fontMono: ['jetbrains', 'geist', 'system'],
    fontSize: ['md', 'sm', 'lg'],
    radius: ['default', 'sharp', 'rounded'],
  });
});

test('defaultOptions uses the first allowlisted value of each field', () => {
  for (const field of fields) {
    assert.equal(defaultOptions[field], optionValues[field][0]);
  }
  assert.deepEqual(defaultOptions, {
    brandTheme: 'klic',
    surface: 'solid-glass',
    fontSans: 'pretendard',
    fontMono: 'jetbrains',
    fontSize: 'md',
    radius: 'default',
  });
});

test('normalizeOptions accepts every allowlisted value and defaults the rest', () => {
  for (const field of fields) {
    for (const allowed of optionValues[field]) {
      const result = normalizeOptions({ [field]: allowed });
      assert.equal(result[field], allowed);
      for (const other of fields) {
        if (other !== field) {
          assert.equal(result[other], defaultOptions[other]);
        }
      }
    }
  }
});

test('normalizeOptions preserves a complete valid selection', () => {
  const selection: AppearanceOptions = {
    brandTheme: 'ocean',
    surface: 'liquid-glass',
    fontSans: 'paperlogy',
    fontMono: 'system',
    fontSize: 'lg',
    radius: 'rounded',
  };
  assert.deepEqual(normalizeOptions(selection), selection);
});

test('normalizeOptions returns defaults for malformed roots', () => {
  const malformed: unknown[] = [
    undefined,
    null,
    'brandTheme',
    0,
    12,
    Number.NaN,
    true,
    false,
    [],
    ['navy'],
    () => 'navy',
    Symbol('options'),
    new Date(0),
  ];
  for (const input of malformed) {
    assert.deepEqual(normalizeOptions(input), defaultOptions);
  }
});

test('normalizeOptions falls back per field for malformed values', () => {
  const badValues: unknown[] = [
    '',
    'klic ',
    ' KLIC',
    'unknown',
    'brand-theme',
    0,
    1,
    true,
    null,
    undefined,
    {},
    [],
    ['klic'],
    new String('klic'),
    { toString: () => 'klic' },
  ];
  for (const field of fields) {
    for (const bad of badValues) {
      const result = normalizeOptions({ [field]: bad });
      assert.equal(result[field], defaultOptions[field]);
    }
  }
});

test('normalizeOptions keeps valid fields while defaulting invalid ones', () => {
  const result = normalizeOptions({
    brandTheme: 'violet',
    surface: 'bogus',
    fontSans: 'suit',
    fontSize: 42,
    radius: 'sharp',
  });
  assert.deepEqual(result, {
    brandTheme: 'violet',
    surface: 'solid-glass',
    fontSans: 'suit',
    fontMono: 'jetbrains',
    fontSize: 'md',
    radius: 'sharp',
  });
});

test('normalizeOptions drops unknown extra keys', () => {
  const result = normalizeOptions({
    ...defaultOptions,
    brandTheme: 'navy',
    extra: 'keep',
    theme: 'dark',
    radiusExtra: 'sharp',
  });
  assert.deepEqual(result, { ...defaultOptions, brandTheme: 'navy' });
  assert.deepEqual(Object.keys(result).sort(), [...fields].sort());
  assert.equal('extra' in result, false);
  assert.equal('theme' in result, false);
});

test('normalizeOptions fills missing fields with defaults', () => {
  assert.deepEqual(normalizeOptions({}), defaultOptions);
  assert.deepEqual(normalizeOptions({ brandTheme: 'emerald' }), {
    ...defaultOptions,
    brandTheme: 'emerald',
  });
  assert.deepEqual(normalizeOptions({ fontSize: 'sm', radius: 'rounded' }), {
    ...defaultOptions,
    fontSize: 'sm',
    radius: 'rounded',
  });
  assert.deepEqual(normalizeOptions({ unknown: 'x' }), defaultOptions);
});

test('applyOptions is a no-op when document is unavailable', () => {
  withDocument(undefined, () => {
    assert.doesNotThrow(() => applyOptions({ ...defaultOptions, brandTheme: 'ocean' }));
  });
});

test('applyOptions writes only the six managed dataset attributes', () => {
  const dataset: Record<string, string> = { existing: 'keep' };
  let styleTouched = false;
  const style = {
    setProperty: () => {
      styleTouched = true;
    },
    removeProperty: () => {
      styleTouched = true;
      return '';
    },
    getPropertyValue: () => '',
  };
  withDocument({ documentElement: { dataset, style } }, () => {
    applyOptions({
      brandTheme: 'emerald',
      surface: 'glass',
      fontSans: 'suit',
      fontMono: 'system',
      fontSize: 'sm',
      radius: 'rounded',
    });
  });
  assert.deepEqual(dataset, {
    existing: 'keep',
    brandTheme: 'emerald',
    surface: 'glass',
    fontSans: 'suit',
    fontMono: 'system',
    fontSize: 'sm',
    radius: 'rounded',
  });
  assert.equal(styleTouched, false);
});

test('applyOptions normalizes malformed runtime values before writing', () => {
  const dataset: Record<string, string> = {};
  withDocument({ documentElement: { dataset } }, () => {
    applyOptions({
      brandTheme: 'bogus',
      surface: 'glass',
      fontSans: 'suit',
    } as unknown as AppearanceOptions);
  });
  assert.deepEqual(dataset, {
    brandTheme: defaultOptions.brandTheme,
    surface: 'glass',
    fontSans: 'suit',
    fontMono: defaultOptions.fontMono,
    fontSize: defaultOptions.fontSize,
    radius: defaultOptions.radius,
  });
});
