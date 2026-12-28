import test from "node:test";
import assert from "node:assert/strict";

import { groupAttention } from "../../src/components/management/groupAttention.ts";

test("groupAttention sums every attention category and excludes normal", () => {
  assert.equal(
    groupAttention({
      suspended: 2,
      outage: 3,
      pending: 5,
      never: 7,
      delayed: 11,
      longUnreported: 13,
      normal: 100,
    }),
    41,
  );
});

test("groupAttention returns zero when no attention categories are present", () => {
  assert.equal(
    groupAttention({
      suspended: 0,
      outage: 0,
      pending: 0,
      never: 0,
      delayed: 0,
      longUnreported: 0,
      normal: 42,
    }),
    0,
  );
});
