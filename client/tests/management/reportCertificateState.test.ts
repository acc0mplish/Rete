import test from 'node:test';
import assert from 'node:assert/strict';
import { reportCertificateState } from '../../src/components/management/reportCertificateState.ts';

const DAY_MS = 86_400_000;
const SOON_WINDOW_MS = 30 * DAY_MS;

const AS_OF = '2026-06-15T12:00:00.000Z';
const RECEIVED_AT = '2026-06-15T11:00:00.000Z';

function shift(iso: string, deltaMs: number): string {
  return new Date(Date.parse(iso) + deltaMs).toISOString();
}

test('returns soon when expiry is 1ms after asOf', () => {
  assert.equal(
    reportCertificateState({
      receivedAt: RECEIVED_AT,
      asOf: AS_OF,
      expiresAt: shift(AS_OF, 1),
    }),
    'soon',
  );
});

test('returns soon when expiry is exactly 30 days after asOf', () => {
  assert.equal(
    reportCertificateState({
      receivedAt: RECEIVED_AT,
      asOf: AS_OF,
      expiresAt: shift(AS_OF, SOON_WINDOW_MS),
    }),
    'soon',
  );
});

test('returns later when expiry is 1ms beyond the 30-day window', () => {
  assert.equal(
    reportCertificateState({
      receivedAt: RECEIVED_AT,
      asOf: AS_OF,
      expiresAt: shift(AS_OF, SOON_WINDOW_MS + 1),
    }),
    'later',
  );
});

test('returns later when expiry is far in the future', () => {
  assert.equal(
    reportCertificateState({
      receivedAt: RECEIVED_AT,
      asOf: AS_OF,
      expiresAt: shift(AS_OF, 365 * DAY_MS),
    }),
    'later',
  );
});

test('returns expired when expiry equals asOf', () => {
  assert.equal(
    reportCertificateState({
      receivedAt: RECEIVED_AT,
      asOf: AS_OF,
      expiresAt: AS_OF,
    }),
    'expired',
  );
});

test('returns expired when expiry is before asOf', () => {
  assert.equal(
    reportCertificateState({
      receivedAt: RECEIVED_AT,
      asOf: AS_OF,
      expiresAt: shift(AS_OF, -1),
    }),
    'expired',
  );
});

test('returns expired when expiry falls between receivedAt and asOf', () => {
  assert.equal(
    reportCertificateState({
      receivedAt: RECEIVED_AT,
      asOf: AS_OF,
      expiresAt: shift(RECEIVED_AT, 30 * 60 * 1000),
    }),
    'expired',
  );
});

test('returns unknown when asOf is before receivedAt', () => {
  assert.equal(
    reportCertificateState({
      receivedAt: RECEIVED_AT,
      asOf: shift(RECEIVED_AT, -1),
      expiresAt: shift(AS_OF, 5 * DAY_MS),
    }),
    'unknown',
  );
});

test('accepts asOf equal to receivedAt', () => {
  assert.equal(
    reportCertificateState({
      receivedAt: RECEIVED_AT,
      asOf: RECEIVED_AT,
      expiresAt: shift(RECEIVED_AT, 5 * DAY_MS),
    }),
    'soon',
  );
});

test('returns unknown for invalid timestamps', () => {
  const invalidValues = ['', 'not-a-date', '2026-13-01T00:00:00.000Z', '2026-06-15'];

  for (const invalid of invalidValues) {
    assert.equal(
      reportCertificateState({
        receivedAt: invalid,
        asOf: AS_OF,
        expiresAt: shift(AS_OF, 5 * DAY_MS),
      }),
      'unknown',
      `invalid receivedAt: ${JSON.stringify(invalid)}`,
    );

    assert.equal(
      reportCertificateState({
        receivedAt: RECEIVED_AT,
        asOf: invalid,
        expiresAt: shift(AS_OF, 5 * DAY_MS),
      }),
      'unknown',
      `invalid asOf: ${JSON.stringify(invalid)}`,
    );

    assert.equal(
      reportCertificateState({
        receivedAt: RECEIVED_AT,
        asOf: AS_OF,
        expiresAt: invalid,
      }),
      'unknown',
      `invalid expiresAt: ${JSON.stringify(invalid)}`,
    );
  }
});
