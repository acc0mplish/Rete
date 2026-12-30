import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { moduleText } from "../src/lib/module-i18n.ts";
import {
  connectionReadiness,
  relayDiagnosis,
  relayDraftCompatibilityReason,
  relayDraftHint,
} from "../src/lib/relay-diagnostics.ts";
import {
  hasRelayUrlParts,
  isTcp443Address,
  normalizeFingerprint,
  validRelayPin,
  validServer,
} from "../src/lib/server-config.ts";
import en from "../src/locales/en.ts";
import { ko } from "../src/locales/ko.ts";

const FP = "ab".repeat(32);
const OLD_TRANSPORT =
  "전송 방식이 포함된 중계 주소는 지원하지 않습니다. TCP 443 전용 모드는 호환성 검토 전까지 사용할 수 없습니다. UDP가 허용된 환경에서 중계 주소를 호스트:포트 형식으로 입력하세요.";

test("accepts explicit lowercase tcp443 hostname and bracketed IPv6 on port 443", () => {
  for (const ok of [
    "tcp443://relay.example.com:443",
    " tcp443://relay.example.com:443 ",
    "tcp443://127.0.0.1:443",
    "tcp443://[2001:db8::1]:443",
    "tcp443://[::ffff:192.0.2.1]:443",
    "tcp443://[fe80::1%en0]:443",
  ]) {
    assert.equal(validServer(ok), true, ok);
    assert.equal(isTcp443Address(ok), true, ok);
  }
  assert.equal(validServer("relay.example.com:443"), true);
  assert.equal(isTcp443Address("relay.example.com:443"), false);
});

test("rejects other schemes, wrong ports, and URL parts on tcp443", () => {
  for (const bad of [
    "tcp://relay.example.com:443",
    "TCP://relay.example.com:443",
    "udp://relay.example.com:443",
    "https://relay.example.com:443",
    "TCP443://relay.example.com:443",
    "Tcp443://relay.example.com:443",
    "tcp443://relay.example.com",
    "tcp443://relay.example.com:7383",
    "tcp443://relay.example.com:0",
    "tcp443://relay.example.com:443/",
    "tcp443://relay.example.com:443/path",
    "tcp443://relay.example.com:443?query",
    "tcp443://relay.example.com:443#fragment",
    "tcp443://user@relay.example.com:443",
    "tcp443://user:pass@relay.example.com:443",
    "tcp443://tcp443://relay.example.com:443",
    "tcp443://2001:db8::1:443",
    "tcp443://[2001:db8::1]:7383",
    "tcp443://[2001:db8::1:443",
    "tcp443://[]:443",
    "tcp443://re lay.example.com:443",
    "tcp443://relay.example.com:0443x",
  ]) {
    assert.equal(validServer(bad), false, bad);
    assert.equal(isTcp443Address(bad), false, bad);
  }
  assert.equal(validServer("relay.example.com:7383"), true);
  assert.equal(validServer("tcp://relay.example.com:443"), false);
  assert.equal(isTcp443Address("relay.example.com:443"), false);
  assert.equal(validServer("not-a-relay"), false);
});

test("tcp443 host validation matches Rust DNS, IPv4, IPv6, and zone rules", () => {
  const label63 = "a".repeat(63);
  const name253 = `${label63}.${label63}.${label63}.${"b".repeat(61)}`;
  for (const ok of [
    "tcp443://Relay-2.example.com.:443",
    "tcp443://192.0.2.1:443",
    "tcp443://[::]:443",
    "tcp443://[0:0:0:0:0:ffff:192.0.2.1]:443",
    "tcp443://[fe80::1%en-0_1.~]:443",
    "tcp443://중계.한국:443",
    "tcp443://réte.example:443",
    `tcp443://${name253}:443`,
    `tcp443://${name253}.:443`,
  ]) {
    assert.equal(validServer(ok), true, ok);
    assert.equal(isTcp443Address(ok), true, ok);
  }
  for (const bad of [
    "tcp443://relay.example.com:0443",
    "tcp443://[2001:db8::1]:0443",
    "tcp443://",
    "tcp443://:443",
    "tcp443://relay..example.com:443",
    "tcp443://relay.example.com..:443",
    "tcp443://.relay.example.com:443",
    "tcp443://-relay.example.com:443",
    "tcp443://relay-.example.com:443",
    "tcp443://relay_name.example.com:443",
    "tcp443://relay!name.example.com:443",
    `tcp443://${"a".repeat(64)}.example.com:443`,
    `tcp443://${name253}c:443`,
    "tcp443://192.0.2.256:443",
    "tcp443://192.0.2:443",
    "tcp443://192.0.2.1.5:443",
    "tcp443://192.0.02.1:443",
    "tcp443://192.0.2.01:443",
    "tcp443://192.0.2.1.:443",
    "tcp443://[2001:db8:::1]:443",
    "tcp443://[2001:db8::1::2]:443",
    "tcp443://[2001:db8::1:2:3:4:5:6:7:8]:443",
    "tcp443://[::ffff:192.0.02.1]:443",
    "tcp443://[::192.0.2]:443",
    "tcp443://[fe80::1%]:443",
    "tcp443://[fe80::1%en 0]:443",
    "tcp443://[fe80::1%en%0]:443",
    "tcp443://[fe80::1%en/0]:443",
    "tcp443://[fe80::1%en:0]:443",
    "tcp443://[fe80::1%한국]:443",
    "tcp443://[2001:db8::1:443",
    "tcp443://[2001:db8::1]]:443",
  ]) {
    assert.equal(validServer(bad), false, bad);
    assert.equal(isTcp443Address(bad), false, bad);
  }
});

test("legacy host:port UDP validation remains unchanged", () => {
  for (const legacy of [
    "relay..example.com:7383",
    "relay_name.example:7383",
    "192.0.02.1:7383",
    "192.0.2.256:7383",
    "relay.example.com:0443",
  ]) {
    assert.equal(validServer(legacy), true, legacy);
    assert.equal(isTcp443Address(legacy), false, legacy);
  }
  assert.equal(relayDraftHint("tcp443://relay..example.com:443"), "scheme");
  assert.equal(relayDraftHint("tcp443://relay.example.com:0443"), "scheme");
});

test("valid tcp443 addresses have no URL-part hint and no transport compatibility reason", () => {
  assert.equal(hasRelayUrlParts("tcp443://relay.example.com:443"), false);
  assert.equal(hasRelayUrlParts("tcp443://relay.example.com:443/path"), true);
  assert.equal(hasRelayUrlParts("https://relay.example.com:443"), true);

  for (const address of [
    "tcp443://relay.example.com:443",
    " tcp443://[2001:db8::1]:443 ",
  ]) {
    assert.notEqual(relayDraftHint(address), "scheme", address);
    assert.equal(relayDraftHint(address), null, address);
    assert.equal(relayDraftCompatibilityReason(address), null, address);
  }
  assert.equal(relayDraftHint("relay.example.com:443"), "port443");
  assert.equal(relayDraftHint("tcp://relay.example.com:443"), "scheme");
  assert.equal(relayDraftHint("TCP443://relay.example.com:443"), "scheme");
  assert.equal(relayDraftCompatibilityReason("tcp://relay.example.com:443"), "controller-unsupported");
});

test("tcp443 model requires an explicit valid nonempty fingerprint while UDP does not", () => {
  for (const address of ["tcp443://relay.example.com:443", "tcp443://[2001:db8::1]:443"]) {
    assert.equal(validRelayPin(address, ""), false, address);
    assert.equal(validRelayPin(address, "   "), false, address);
    assert.equal(validRelayPin(address, "not-hex"), false, address);
    assert.equal(validRelayPin(address, "ab".repeat(31)), false, address);
    assert.equal(validRelayPin(address, FP), true, address);
    assert.equal(validRelayPin(address, Array(32).fill("AB").join(":")), true, address);
  }
  assert.equal(validRelayPin("relay.example.com:443", ""), true);
  assert.equal(validRelayPin("relay.example.com:443", "bad"), false);
  assert.equal(normalizeFingerprint(""), "");
});

test("SettingsView enforces the fingerprint guard for tcp443 saves", () => {
  const source = readFileSync(new URL("../src/components/SettingsView.tsx", import.meta.url), "utf8");
  assert.match(source, /isTcp443Address\(address\)/);
  assert.match(source, /validRelayPin\(address, fingerprint\)/);
  assert.match(source, /canSave = addressOk && pinOk/);
  assert.match(source, /!canSave \|\| !validRelayPin\(server, fingerprint\)/);
  assert.match(source, /server\.fingerprintRequired/);
});

test("transport diagnosis recognizes the legacy exact error and the new leading sentence", () => {
  assert.equal(relayDiagnosis({ kind: "failed", detail: OLD_TRANSPORT }), "transport");
  for (const detail of [
    "전송 방식이 포함된 중계 주소는 지원하지 않습니다.",
    "전송 방식이 포함된 중계 주소는 지원하지 않습니다. tcp443://호스트:443 형식만 사용하세요.",
    "전송 방식이 포함된 중계 주소는 지원하지 않습니다. TCP 443 전용 모드는 tcp443://호스트:443 형식으로 입력하세요.",
  ]) {
    assert.equal(relayDiagnosis({ kind: "failed", detail }), "transport", detail);
  }
  for (const detail of [
    `outer error: ${OLD_TRANSPORT}`,
    `${OLD_TRANSPORT} extra`,
    `${OLD_TRANSPORT} `,
    "Other failure",
  ]) {
    assert.equal(relayDiagnosis({ kind: "failed", detail }), null, detail);
  }
  assert.deepEqual(connectionReadiness({
    relay: { problem: { kind: "failed", detail: "전송 방식이 포함된 중계 주소는 지원하지 않습니다. 확인하세요." } },
  }), {
    policy: "configured", webLogin: "unknown", relayUdp: "unknown",
    relayAddress: "unsupported-transport", direct: "unknown",
  });
});

test("native TCP/QUIC/TLS failure and response timeout details classify like UDP", () => {
  const tls = "중계 TCP/QUIC/TLS 보안 연결 실패. 관리자에게 중계 인증서와 지문, Rete 버전 간 호환성을 확인하세요.";
  const response = "중계 TCP/QUIC 연결 후 Rete 응답 시간 초과. 중계 서버 상태와 Rete 버전을 확인하세요.";
  for (const detail of [tls, `${tls}: transport error`]) {
    assert.equal(relayDiagnosis({ kind: "serverUnreachable", detail }), "trust", detail);
    assert.equal(connectionReadiness({ relay: { problem: { kind: "serverUnreachable", detail } } }).relayUdp, "trust");
  }
  for (const detail of [response, `${response}: detail`]) {
    assert.equal(relayDiagnosis({ kind: "serverUnreachable", detail }), "response", detail);
    assert.equal(connectionReadiness({ relay: { problem: { kind: "serverUnreachable", detail } } }).relayUdp, "response");
  }
  assert.equal(relayDiagnosis({
    kind: "serverUnreachable",
    detail: "중계 QUIC/TLS 보안 연결 실패. 관리자에게 중계 인증서와 지문, Rete 버전 간 호환성을 확인하세요.: x",
  }), "trust");
  assert.equal(relayDiagnosis({
    kind: "serverUnreachable",
    detail: "중계 QUIC 연결 후 Rete 응답 시간 초과. 중계 서버 상태와 Rete 버전을 확인하세요.",
  }), "response");
  assert.equal(relayDiagnosis({ kind: "serverUnreachable", detail: `outer: ${tls}` }), "unknown");
  assert.equal(relayDiagnosis({
    kind: "serverUnreachable",
    detail: "중계 DNS 조회 실패 (tcp443://relay.example.com:443). 중계 주소와 포트, 사내 DNS의 A/AAAA 레코드를 확인하세요.",
  }), "dns");
  assert.equal(relayDiagnosis({
    kind: "serverUnreachable",
    detail: "중계 UDP/QUIC 연결 시간 초과 (relay.example.com:7383). UDP 차단 여부는 확인되지 않았습니다.",
  }), "udp");
});

test("Korean and English relay guidance documents tcp443, fingerprint requirement, and UDP 443 preservation", () => {
  for (const lang of ["en", "ko"] as const) {
    const scheme = moduleText("relayGuide.scheme", lang);
    const transport = moduleText("relayGuide.transport", lang);
    const port443 = moduleText("relayGuide.port443", lang);
    for (const [name, text] of [["scheme", scheme], ["transport", transport], ["port443", port443]] as const) {
      assert.ok(text.includes("tcp443://host:443"), `${lang}/${name}: host form`);
      assert.ok(text.includes("tcp443://[IPv6]:443"), `${lang}/${name}: IPv6 form`);
      assert.match(text, lang === "ko" ? /지문/ : /fingerprint/i, `${lang}/${name}: fingerprint`);
      assert.ok(text.includes("UDP"), `${lang}/${name}: UDP`);
    }
    assert.ok(transport.includes("host:port"), `${lang}/transport`);
    assert.ok(transport.includes("[IPv6]:port"), `${lang}/transport`);
    assert.ok(transport.includes("QUIC"), `${lang}/transport`);
    assert.ok(transport.includes("TCP"), `${lang}/transport`);
    assert.ok(transport.includes("443"), `${lang}/transport`);
    assert.match(port443, /TCP/, `${lang}/port443`);
    assert.match(port443, lang === "ko" ? /자동 전환되지|전환하지/ : /does not switch/i, `${lang}/port443`);
    for (const context of ["relayGuide.desktop", "relayGuide.web"] as const) {
      const copy = moduleText(context, lang);
      assert.ok(copy.includes("tcp443://"), `${lang}/${context}`);
      assert.match(copy, lang === "ko" ? /지문/ : /fingerprint/i, `${lang}/${context}`);
      assert.ok(!/cannot carry|사용할 수 없습니다/.test(copy), `${lang}/${context} stale TCP-only claim`);
    }
  }
  for (const [lang, dict] of [["en", en], ["ko", ko]] as const) {
    const invalid = String(dict["server.invalidAddress"]);
    const required = String(dict["server.fingerprintRequired"]);
    assert.ok(invalid.includes("tcp443://"), `${lang}/server.invalidAddress`);
    assert.ok(required.includes("tcp443://"), `${lang}/server.fingerprintRequired`);
    assert.match(required, lang === "ko" ? /지문/ : /fingerprint/i, `${lang}/server.fingerprintRequired`);
  }
  assert.notEqual(moduleText("relayGuide.transport", "en"), moduleText("relayGuide.transport", "ko"));
});
