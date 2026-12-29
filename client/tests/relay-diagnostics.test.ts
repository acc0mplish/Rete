import assert from "node:assert/strict";
import { test } from "node:test";
import { moduleText } from "../src/lib/module-i18n.ts";
import { overlayPaths, symptoms } from "../src/lib/private-relay.ts";
import { connectionReadiness, lastRelayFailure, relayDiagnosis, relayDraftHint, relayFollowUp } from "../src/lib/relay-diagnostics.ts";

const followUpKinds = ["dns", "udp", "trust", "version", "response", "lost"] as const;

test("classifies current relay connection error prefixes only at the start", () => {
  const cases = [
    ["중계 DNS 조회 실패 (relay.example:443). 중계 주소와 포트를 확인하세요.: lookup failed", "dns"],
    ["중계 UDP/QUIC 연결 시간 초과 (relay.example:443). UDP 차단 여부는 확인되지 않았습니다.", "udp"],
    ["중계 인증서를 확인할 수 없습니다 (192.0.2.1:443). 관리자에게 중계 인증서 설정을 확인하세요.", "trust"],
    ["중계 QUIC/TLS 보안 연결 실패. 관리자에게 중계 인증서와 지문, Rete 버전 간 호환성을 확인하세요.: transport error", "trust"],
    ["중계 QUIC 연결 후 Rete 응답 시간 초과. 중계 서버 상태와 Rete 버전을 확인하세요.", "response"],
  ] as const;
  for (const [detail, expected] of cases) {
    assert.equal(relayDiagnosis({ kind: "serverUnreachable", detail }), expected, detail);
    assert.equal(relayDiagnosis({ kind: "serverUnreachable", detail: `outer error: ${detail}` }), "unknown", detail);
    assert.equal(relayDiagnosis({ kind: "serverLost", detail }), "lost", detail);
    assert.equal(relayDiagnosis({ kind: "failed", detail }), null, detail);
    assert.equal(lastRelayFailure({ kind: "serverUnreachable", detail }), expected, detail);
    assert.equal(lastRelayFailure({ kind: "serverUnreachable", detail: `outer error: ${detail}` }), null, detail);
    assert.equal(lastRelayFailure({ kind: "serverLost", detail }), "lost", detail);
    assert.equal(lastRelayFailure({ kind: "failed", detail }), null, detail);
  }
});

test("handles typed relay errors and excludes session timeouts", () => {
  assert.equal(relayDiagnosis({ kind: "certMismatch" }), "trust");
  assert.equal(relayDiagnosis({ kind: "incompatible", server: 2, client: 1 }), "version");
  assert.equal(relayDiagnosis({ kind: "serverLost", detail: "" }), "lost");
  assert.equal(relayDiagnosis({ kind: "serverUnreachable", detail: "" }), "unknown");
  assert.equal(relayDiagnosis({
    kind: "serverUnreachable",
    detail: "중계 QUIC 연결을 확인하지 못했습니다 (192.0.2.1:443).",
  }), "unknown");
  assert.equal(relayDiagnosis({ kind: "serverTimeout" }), null);
  assert.equal(relayDiagnosis(null), null);
  assert.equal(relayDiagnosis(undefined), null);
});

test("last relay failure excludes unknown details and unrelated problems", () => {
  assert.equal(lastRelayFailure({ kind: "certMismatch" }), "trust");
  assert.equal(lastRelayFailure({ kind: "incompatible", server: 2, client: 1 }), "version");
  assert.equal(lastRelayFailure({ kind: "serverTimeout" }), null);
  assert.equal(lastRelayFailure(null), null);
  assert.equal(lastRelayFailure(undefined), null);

  for (const detail of ["", "중계 QUIC 연결을 확인하지 못했습니다.", null, undefined, 42, {}]) {
    const problem = { kind: "serverUnreachable", detail: detail as string } as const;
    assert.equal(relayDiagnosis(problem), "unknown");
    assert.equal(lastRelayFailure(problem), null);
  }
});

test("keeps observed relay follow-up across manual and overlay selections without duplicating advice", () => {
  const matchingSymptoms = {
    dns: "dns",
    udp: null,
    trust: "trust",
    version: "version",
    response: null,
    lost: null,
  } as const;

  for (const observed of [...followUpKinds, null]) {
    for (const symptom of symptoms) {
      for (const overlay of overlayPaths) {
        const expected = overlay === "unknown" && (
          symptom === "unknown" || (observed !== null && symptom === matchingSymptoms[observed])
        ) ? null : observed;
        assert.equal(relayFollowUp(observed, symptom, overlay), expected, `${observed}/${symptom}/${overlay}`);
      }
    }
  }
});

test("does not confuse UDP timeouts with manual blocking or QUIC response delays", () => {
  const udp = lastRelayFailure({ kind: "serverUnreachable", detail: "중계 UDP/QUIC 연결 시간 초과 (relay.example:443)." });
  const response = lastRelayFailure({ kind: "serverUnreachable", detail: "중계 QUIC 연결 후 Rete 응답 시간 초과." });

  for (const symptom of ["timeout", "udpBlocked"] as const) {
    assert.equal(relayFollowUp(udp, symptom, "unknown"), "udp");
    assert.equal(relayFollowUp(response, symptom, "unknown"), "response");
  }
});

test("clears the relay follow-up after recovery with selections retained", () => {
  assert.equal(relayFollowUp(lastRelayFailure({ kind: "certMismatch" }), "trust", "derp"), "trust");
  assert.equal(relayFollowUp(lastRelayFailure(null), "trust", "derp"), null);
  const lost = lastRelayFailure({ kind: "serverLost", detail: "connection closed" });
  assert.equal(relayFollowUp(lost, "udpBlocked", "derp"), "lost");
  assert.equal(relayFollowUp(lastRelayFailure(null), "udpBlocked", "derp"), null);
});

test("provides distinct relay follow-up actions with diagnosis-specific guidance in each language", () => {
  const guidance = {
    en: {
      dns: [/DNS/],
      udp: [/TCP/, /Tailscale/, /UDP/],
      trust: [/fingerprint/i],
      version: [/version/i],
      response: [/QUIC/, /UDP/, /does not prove/i],
      lost: [/UDP/, /Tailscale/],
    },
    ko: {
      dns: [/DNS/],
      udp: [/TCP/, /Tailscale/, /UDP/],
      trust: [/지문/],
      version: [/버전/],
      response: [/QUIC/, /UDP/, /단정할 수 없/],
      lost: [/UDP/, /Tailscale/],
    },
  };

  for (const lang of ["en", "ko"] as const) {
    const messages = followUpKinds.map((kind) => {
      const message = moduleText(`privateRelay.followUp.${kind}`, lang)?.trim();
      assert.ok(message, `${lang}/${kind}`);
      for (const pattern of guidance[lang][kind]) {
        assert.match(message, pattern, `${lang}/${kind}`);
      }
      return message;
    });
    assert.equal(new Set(messages).size, followUpKinds.length, lang);
  }
});

test("provides dedicated relay disconnect copy for each surface in both languages", () => {
  const keys = ["relayGuide.lost", "privateRelay.observed.lost", "privateRelay.followUp.lost"] as const;
  const disconnect = { en: /lost|disconnect|dropped/i, ko: /끊|손실|종료/ };

  for (const lang of ["en", "ko"] as const) {
    for (const key of keys) {
      const message = moduleText(key, lang)?.trim();
      assert.ok(message, `${lang}/${key}`);
      assert.match(message, disconnect[lang], `${lang}/${key}`);
    }
  }
});

test("draft hint prioritizes scheme, then URL parts, then valid port 443", () => {
  for (const address of ["https://relay.example:443", " TCP://relay.example:443 ", "://", "https://user@relay.example:443/path?query#fragment"]) {
    assert.equal(relayDraftHint(address), "scheme", address);
  }
  for (const address of [
    "user:password@relay.example:443", "user@relay.example:443",
    "relay.example:443/path", "[2001:db8::1]:443?query", "relay.example:443#fragment",
  ]) {
    assert.equal(relayDraftHint(address), "urlParts");
  }
  for (const address of ["relay.example:443", "[2001:db8::1]:443", " relay.example:00443\t"]) {
    assert.equal(relayDraftHint(address), "port443", address);
  }
  for (const address of [
    "", " ", "relay443", "relay443:7383", "relay:4433", "[2001:db8::443]:7383",
    "2001:db8::1:443", "[2001:db8::1:443", ":443", "re lay:443", "relay: 443",
    "relay:+443",
  ]) {
    assert.equal(relayDraftHint(address), null, address);
  }
});

test("requires independent observations for web login, relay UDP, and direct", () => {
  assert.deepEqual(connectionReadiness(), {
    policy: "configured", webLogin: "unknown", relayUdp: "unknown",
    relayAddress: "unknown", direct: "unknown",
  });
  assert.deepEqual(connectionReadiness({ privateOnly: true, webLogin: "ready" }), {
    policy: "private-only", webLogin: "ready", relayUdp: "unknown",
    relayAddress: "unknown", direct: "unknown",
  });
  assert.deepEqual(connectionReadiness({
    privateOnly: true,
    webLogin: "authentication",
    relay: { problem: { kind: "incompatible", server: 2, client: 1 } },
    direct: "pairingFailed",
  }), {
    policy: "private-only", webLogin: "authentication", relayUdp: "version",
    relayAddress: "unknown", direct: "authentication",
  });
  assert.equal(connectionReadiness({ relay: { outcome: "authentication" } }).relayUdp, "authentication");
  assert.equal(connectionReadiness({ direct: "peerIncompatible" }).direct, "version");
  assert.equal(connectionReadiness({ direct: "hostKeyChanged" }).direct, "trust");
  assert.equal(connectionReadiness({ relay: { problem: { kind: "certMismatch" } } }).relayUdp, "trust");
  assert.equal(connectionReadiness({ relay: { outcome: "ready" } }).relayUdp, "ready");
  assert.equal(connectionReadiness({ relay: { problem: null } }).relayUdp, "unknown");
});

test("returns fixed codes and scopes the existing UDP diagnosis to relay", () => {
  const detail = "중계 UDP/QUIC 연결 시간 초과 (relay.example:443).";
  assert.deepEqual(connectionReadiness({
    relay: { outcome: "ready", problem: { kind: "serverUnreachable", detail } },
    direct: "ready",
  }), {
    policy: "configured", webLogin: "unknown", relayUdp: "udp",
    relayAddress: "unknown", direct: "ready",
  });
});
