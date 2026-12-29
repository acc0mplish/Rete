import assert from "node:assert/strict";
import { test } from "node:test";
import { sanitizeTailscaleResult } from "../src/lib/tailscale.ts";
import { tailscaleDraftAddress, tailscalePortForDraft } from "../src/lib/tailscale-address.ts";

const peer = { dnsName: "Device.Example.ts.net.", ipv4: "100.64.0.2", ipv6: "FD7A:115C:A1E0::2" };
const result = (peers: unknown[], truncated = false) => ({ status: "ok", peers, truncated });

test("projects only sanitized peer fields and normalizes MagicDNS and IPv6", () => {
  assert.deepEqual(sanitizeTailscaleResult({
    ...result([{ ...peer, user: "private" }], true), rawStatus: "private",
  }), result([{ dnsName: "device.example.ts.net", ipv4: peer.ipv4, ipv6: "fd7a:115c:a1e0::2" }], true));
  assert.deepEqual(sanitizeTailscaleResult(result([])), result([]));
});

test("accepts each supported address family on its own", () => {
  for (const candidate of [
    { dnsName: "device.example.ts.net", ipv4: null, ipv6: null },
    { dnsName: null, ipv4: "100.127.255.255", ipv6: null },
    { dnsName: null, ipv4: null, ipv6: "fd7a:115c:a1e0::2" },
  ]) {
    assert.deepEqual(sanitizeTailscaleResult(result([candidate])), result([candidate]));
  }
});

test("rejects malformed results without exposing any supplied data", () => {
  for (const input of [
    null, [], { status: "unknown" }, { ...result([]), truncated: 1 },
    result(Array(101).fill(peer)), result(Array(1)), result([null]), result([{ ipv4: peer.ipv4 }]),
    result([{ dnsName: null, ipv4: null, ipv6: null }]),
    result([{ ...peer, dnsName: "https://device.example.ts.net" }]),
    result([{ ...peer, dnsName: "www.example.com" }]),
    result([{ ...peer, dnsName: "device.example.ts.net\n" }]),
    result([{ ...peer, ipv4: "100.128.0.1" }]),
    result([{ ...peer, ipv4: "100.64.0.01" }]),
    result([{ ...peer, ipv6: "fd7a:115c:a1e0::1%eth0" }]),
    result([{ ...peer, ipv6: "fd7a:115c:a1e1::2" }]),
  ]) {
    assert.deepEqual(sanitizeTailscaleResult(input), { status: "invalid" });
  }
  for (const status of ["invalid", "unavailable", "signedOut", "timeout", "busy"]) {
    assert.deepEqual(sanitizeTailscaleResult({ status, detail: "private" }), { status });
  }
});

test("uses the existing explicit port and brackets selected IPv6", () => {
  for (const address of ["", "relay.invalid", "fd7a:115c:a1e0::41641", "relay.invalid:0", "relay.invalid:65536"]) {
    assert.equal(tailscalePortForDraft(address), "7383");
  }
  assert.equal(tailscalePortForDraft(" relay.invalid:41641 "), "41641");
  assert.equal(tailscalePortForDraft("[fd7a:115c:a1e0::1]:00443"), "00443");
  assert.equal(tailscaleDraftAddress("fd7a:115c:a1e0::2", "00443"), "[fd7a:115c:a1e0::2]:00443");
  assert.equal(tailscaleDraftAddress("device.example.ts.net", "1"), "device.example.ts.net:1");
  assert.equal(tailscaleDraftAddress("100.64.0.2", "65535"), "100.64.0.2:65535");
  for (const port of ["", "0", "65536", "7e3", "-1", " 7383", "7383\n"]) {
    assert.equal(tailscaleDraftAddress("100.64.0.2", port), null);
  }
});
