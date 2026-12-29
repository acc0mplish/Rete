import assert from "node:assert/strict";
import { test } from "node:test";
import { recoveryView } from "../src/lib/recovery-view.ts";

for (const lang of ["en", "ko"] as const) {
  test(`${lang} shows elapsed time and limits the action to waiting`, () => {
    const waiting = recoveryView({ phase: "waiting", elapsedMs: 1999 }, lang);
    assert.equal(waiting?.elapsed, lang === "en" ? "1s elapsed · 15s limit" : "1초 경과 · 최대 15초");
    assert.equal(waiting?.action, lang === "en" ? "Restore view" : "보기 복구");
    assert.equal(waiting?.blurred, true);

    const restoring = recoveryView({ phase: "restoring", elapsedMs: 2000 }, lang);
    assert.equal(restoring?.action, null);
    assert.equal(restoring?.blurred, true);
    assert.equal(recoveryView({ phase: "connected" }, lang), null);
  });

  test(`${lang} explains disabled and blocked recovery`, () => {
    const disabled = recoveryView({ phase: "blocked", reason: "disabled" }, lang);
    const approval = recoveryView({ phase: "blocked", reason: "approval" }, lang);
    assert.ok(disabled?.message && approval?.message);
    assert.notEqual(disabled.message, approval.message);
    assert.equal(disabled.detail, null);

    for (const reason of ["expired", "hidden", "target", "session", "unavailable"] as const) {
      const blocked = recoveryView({ phase: "blocked", reason }, lang);
      assert.ok(blocked?.message);
      assert.equal(blocked.detail, approval.message);
      assert.equal(blocked.action, null);
      assert.equal(blocked.blurred, false);
      assert.equal(blocked.elapsed, null);
    }
  });
}
