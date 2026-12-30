import assert from "node:assert/strict";
import { test } from "node:test";
import { getLang, setLang, t } from "../src/lib/i18n.ts";
import { privacyHint } from "../src/lib/virtual-restore.ts";

const pending = "local display recovery still pending";
const displayLost = "virtual display lost during privacy mode";
const driverMissing = "virtual display driver unavailable during privacy mode";
const liveSession = {
  sid: 7, state: "live", mode: "desktop", hostPlatform: "windows",
  privacyState: "failed", privacyDetail: pending,
  privacyWarning: true, inputProtectionWarning: false,
} as const;

test("session privacy notice follows the active locale and current recovery report", () => {
  const previousLang = getLang();
  try {
    for (const [lang, pendingCopy, driverCopy] of [
      ["en", "Local display recovery is still pending.", "The virtual display driver is unavailable."],
      ["ko", "로컬 디스플레이 복구가 아직 완료되지 않았습니다.", "가상 디스플레이 드라이버를 사용할 수 없어 가상 화면을 제공할 수 없습니다."],
    ] as const) {
      setLang(lang);
      const lostCopy = lang === "en"
        ? "The virtual display was lost during privacy mode."
        : "프라이버시 모드 중 가상 디스플레이 연결이 끊어졌습니다.";
      const hazard = lang === "en"
        ? "The selected privacy method is unavailable."
        : "선택한 프라이버시 방식을 사용할 수 없습니다.";
      for (const privacyState of ["failed", "unavailable"] as const) {
        const session = { ...liveSession, privacyState };
        const unavailable = t("privacy.unavailable");
        const fallback = privacyState === "failed" ? t("privacy.failed", { detail: "—" }) : unavailable;
        for (const [detail, copy] of [[pending, pendingCopy], [displayLost, lostCopy], [driverMissing, driverCopy]] as const) {
          const reported = { ...session, privacyDetail: detail };
          const hint = privacyHint(reported);
          if (privacyState === "failed") {
            assert.equal(hint, t("privacy.failed", { detail: copy }));
          } else if (detail === displayLost) {
            assert.equal(hint, `${hazard} ${lostCopy}`);
          } else {
            assert.ok(hint.startsWith(unavailable));
            assert.ok(hint.endsWith(copy));
          }
          if (detail === displayLost) assert.doesNotMatch(hint, /driver|드라이버/i);
          assert.equal(privacyHint({ ...reported, inputProtectionWarning: true }), t("privacy.inputProtectionRequired"));
          assert.equal(privacyHint({ ...reported, sid: 8, privacyDetail: null }), fallback);
          assert.equal(privacyHint({ ...reported, sid: null }), fallback);
          assert.equal(privacyHint({ ...reported, state: "reconnecting" }), fallback);
          assert.equal(privacyHint({ ...reported, state: "closed" }), fallback);
        }
        for (const detail of [pending, displayLost, driverMissing]) {
          const nearMatch = `${detail} `;
          assert.equal(
            privacyHint({ ...session, privacyDetail: nearMatch }),
            privacyState === "failed" ? t("privacy.failed", { detail: nearMatch }) : unavailable,
          );
        }
      }
      const ordinaryDetail = "privacy.on";
      for (const hostPlatform of ["windows", "mac", "linux"] as const) {
        assert.equal(
          privacyHint({ ...liveSession, hostPlatform, privacyDetail: ordinaryDetail }),
          t("privacy.failed", { detail: ordinaryDetail }),
        );
      }
      assert.equal(privacyHint({ ...liveSession, privacyDetail: null }), t("privacy.failed", { detail: "—" }));
      assert.equal(
        privacyHint({ ...liveSession, privacyState: "off", privacyWarning: false }),
        t("privacy.off"),
      );
      assert.equal(
        privacyHint({ ...liveSession, sid: 8, privacyDetail: null, privacyState: "unavailable" }),
        t("privacy.unavailable"),
      );
      assert.equal(
        privacyHint({ ...liveSession, hostPlatform: "mac", privacyState: "unavailable" }),
        t("privacy.unavailableMac"),
      );
    }
  } finally {
    setLang(previousLang);
  }
});
