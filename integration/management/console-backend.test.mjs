// Root test entrypoint so CI discovers the console backend suite.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';

const CONSOLE_URL = new URL('./console/', import.meta.url);

test('console backend suites are discovered and loaded', async () => {
  const files = readdirSync(CONSOLE_URL, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map(entry => entry.name)
    .sort();
  assert.ok(files.length > 0, 'no console backend test files found');
  for (const file of files) {
    await import(new URL(file, CONSOLE_URL).href);
  }
});
