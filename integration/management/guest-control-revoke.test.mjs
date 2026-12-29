import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./guest-control-grade.test.mjs";

for (const cause of ["revoked", "departed", "replaced", "sign-in-changed"]) {
  test(`${cause} retires the old approval across rejoin`, () => {
    const { control, viewers, join, request, sign } = fixture();
    const guest = join(1);
    const token = sign(guest.membership);
    assert.ok(control.approve(guest.membership, token));
    assert.equal(request(guest).decision, "allow");
    if (cause === "sign-in-changed") {
      const signedIn = Object.freeze({ ...viewers.get(1), authority: {} });
      viewers.set(1, signedIn);
      assert.equal(request(guest).reason, "binding-stale");
      assert.equal(control.join(signedIn), undefined);
    } else if (cause !== "replaced") {
      assert.equal(control.remove(guest.membership, cause), true);
    }
    const next = join(1, guest.tab, cause === "sign-in-changed" ? {} : guest.authority);
    assert.equal(control.approve(next.membership, token), false);
    const denied = request(guest);
    assert.deepEqual(denied, { action: "basic-indicator", decision: "deny", reason: "binding-stale" });
    assert.equal(control.receipts().at(-1), denied);
    assert.equal(request(next).reason, "approval-required");
    assert.ok(control.approve(next.membership, sign(next.membership)));
    assert.equal(request(next).decision, "allow");
  });
}

test("a signed transfer binds the indicator to the new exact member", () => {
  const { control, join, request, sign } = fixture();
  const first = join(1);
  const second = join(2);
  assert.ok(control.approve(first.membership, sign(first.membership)));
  assert.equal(request(second).reason, "approval-required");
  assert.ok(control.approve(second.membership, sign(second.membership)));
  assert.equal(request(first).reason, "approval-required");
  assert.equal(request(second).decision, "allow");
  control.close();
  assert.equal(request(second).reason, "binding-stale");
});

test("a signed approval from another room cannot permit the same viewer slot", () => {
  const original = fixture();
  const other = fixture();
  const first = original.join(1);
  const second = other.join(1, first.tab, first.authority);
  assert.equal(other.control.approve(second.membership, original.sign(first.membership)), false);
  assert.equal(other.request(second).reason, "approval-required");
});
