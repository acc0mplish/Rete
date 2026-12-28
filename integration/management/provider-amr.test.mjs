import assert from 'node:assert/strict';
import test from 'node:test';
import { adminMfaClaims } from './tests/provider/amr.mjs';

test('synthetic MFA claims require an explicit boolean opt-in for u1', () => {
  assert.deepEqual(adminMfaClaims(true, 'u1'), { amr: ['pwd', 'mfa'] });
  for (const setting of [undefined, false, null, 'true', 1]) {
    assert.deepEqual(adminMfaClaims(setting, 'u1'), {});
  }
  for (const subject of ['u2', 'outsider', 'scale-operator-01', 'scale-operator-20']) {
    assert.deepEqual(adminMfaClaims(true, subject), {});
  }
});
