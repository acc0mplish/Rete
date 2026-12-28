import assert from 'node:assert/strict';
import test from 'node:test';
import { parseReadinessReply } from './readiness-reply.mjs';

const initial = { state: 'initial', hasReport: false, collectionOutage: false };
const initialJSON = JSON.stringify(initial);
const syntheticSecret = 'synthetic-readiness-secret';

function assertInvalid(bytes, localSequence, label) {
  assert.throws(() => parseReadinessReply(bytes, localSequence), error => {
    assert.equal(Object.getPrototypeOf(error), Error.prototype, label);
    assert.equal(error.name, 'Error', label);
    assert.equal(error.message, 'Invalid readiness response', label);
    assert.equal(error.cause, undefined, label);
    assert.ok(!String(error.stack).includes(syntheticSecret), label);
    assert.ok(!JSON.stringify(error).includes(syntheticSecret), label);
    return true;
  }, label);
}

test('matches all readiness states and flags against the request sequence', () => {
  const allowedStates = [
    [null, ['initial', 'behind', 'suspended']],
    [1, ['current', 'ahead', 'behind', 'suspended']],
    [7, ['current', 'ahead', 'behind', 'suspended']],
    [Number.MAX_SAFE_INTEGER - 1, ['current', 'ahead', 'behind', 'suspended']],
  ];
  for (const [sequence, allowed] of allowedStates) {
    for (const state of ['initial', 'current', 'ahead', 'behind', 'suspended']) {
      for (const hasReport of [false, true]) {
        for (const collectionOutage of [false, true]) {
          const expected = { state, hasReport, collectionOutage };
          const bytes = Buffer.from(JSON.stringify(expected));
          const label = `sequence=${sequence}, state=${state}, hasReport=${hasReport}, collectionOutage=${collectionOutage}`;
          // A site move can clear report history while preserving the sequence.
          if (allowed.includes(state) && (state !== 'initial' || !hasReport)) {
            assert.deepEqual(parseReadinessReply(bytes, sequence), expected, label);
          } else {
            assertInvalid(bytes, sequence, label);
          }
        }
      }
    }
  }
});

test('rejects local sequences outside the request contract', () => {
  const replies = [Buffer.from(initialJSON), Buffer.from(initialJSON.replace('initial', 'current'))];
  for (const sequence of [undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '7', true, 7n, {}, []]) {
    for (const bytes of replies) {
      assertInvalid(bytes, sequence, `sequence=${String(sequence)} (${typeof sequence})`);
    }
  }
});

test('accepts JSON whitespace, field reordering and unique escaped keys', () => {
  const bytes = Buffer.from(String.raw` {
    "has\u0052eport": false,
    "collectionOutage": false,
    "st\u0061te": "initial"
  }` + '\t\r\n');
  assert.deepEqual(parseReadinessReply(bytes, null), initial);
});

test('rejects literal and escaped duplicates even when the final value is valid', () => {
  for (const [label, json] of [
    ['state', initialJSON.replace('"state":', '"state":"behind","state":')],
    ['identical values', initialJSON.replace('"state":', '"state":"initial","state":')],
    ['hasReport', initialJSON.replace('"hasReport":', '"hasReport":true,"hasReport":')],
    ['collectionOutage', initialJSON.replace('"collectionOutage":', '"collectionOutage":true,"collectionOutage":')],
    ['escaped then literal', initialJSON.replace('"state":', String.raw`"st\u0061te":"behind","state":`)],
    ['literal then escaped', initialJSON.replace('"state":', String.raw`"state":"behind","st\u0061te":`)],
  ]) {
    assertInvalid(Buffer.from(json), null, label);
  }
});

test('rejects malformed or unexpected JSON with a fixed error', () => {
  for (const [label, json] of [
    ['null', 'null'],
    ['array', `[${initialJSON}]`],
    ['primitive', 'true'],
    ['empty object', '{}'],
    ['missing state', '{"hasReport":false,"collectionOutage":false}'],
    ['missing hasReport', '{"state":"initial","collectionOutage":false}'],
    ['missing collectionOutage', '{"state":"initial","hasReport":false}'],
    ['extra key', initialJSON.replace('}', `,"extra":"${syntheticSecret}"}`)],
    ['unknown state', initialJSON.replace('initial', syntheticSecret)],
    ['numeric state', initialJSON.replace('"initial"', '1')],
    ['string flag', initialJSON.replace('"hasReport":false', '"hasReport":"false"')],
    ['numeric flag', initialJSON.replace('"collectionOutage":false', '"collectionOutage":0')],
    ['null flag', initialJSON.replace('"hasReport":false', '"hasReport":null')],
    ['nested flag', initialJSON.replace('"collectionOutage":false', '"collectionOutage":{}')],
    ['truncated object', initialJSON.slice(0, -1)],
    ['trailing input', initialJSON + syntheticSecret],
  ]) {
    assertInvalid(Buffer.from(json), null, label);
  }
});

test('requires a Buffer with strict UTF-8 and enforces the 4096-byte limit', () => {
  const bytes = Buffer.from(initialJSON);
  const maximum = Buffer.concat([bytes, Buffer.alloc(4096 - bytes.length, 0x20)]);
  assert.deepEqual(parseReadinessReply(maximum, null), initial);

  for (const [label, invalid] of [
    ['string', initialJSON],
    ['plain Uint8Array', Uint8Array.from(bytes)],
    ['empty Buffer', Buffer.alloc(0)],
    ['one byte of whitespace', Buffer.from(' ')],
    ['4097 bytes', Buffer.concat([maximum, Buffer.from(' ')])],
    ['UTF-8 BOM', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bytes])],
    ['malformed UTF-8', Buffer.concat([bytes, Buffer.from([0xc3, 0x28])])],
  ]) {
    assertInvalid(invalid, null, label);
  }
});
