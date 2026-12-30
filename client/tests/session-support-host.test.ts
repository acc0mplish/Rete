import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clientSupportServer, supportAction,
} from "../../integration/management/tests/support-client-session.mjs";
import { host, operator } from "../../integration/management/tests/support-host-fixture.mjs";
import { clientSession } from "./fixtures/support-host-lifecycle.ts";

const channels = ["input", "transfer"] as const;
const effects = ["client", "host", "grant", "hold"];
const openChannels = { input: { open: true, queued: true }, transfer: { open: true, queued: true } };

test("independent host receipts settle a hidden client once and keep its sibling isolated", { timeout: 15_000 }, async t => {
  const server = clientSupportServer(t);
  const { fixture, support, read, receipts, settle } = server;
  for (const id of ["relay", "direct"]) {
    fixture.connect(id);
    for (const kind of channels) {
      fixture.queue(id, kind);
      fixture.deliver(id, kind);
      support.queueFrame(operator, id, kind);
    }
  }
  const relay = clientSession(server, "relay");
  const direct = clientSession(server, "direct");
  const approval = server.approval("relay");
  const directApproval = server.approval("direct");

  assert.equal(relay.canUpdate(), false);
  assert.equal(direct.canUpdate(), false);
  assert.equal(relay.bridge.hide()?.id, "relay");
  const hidden = relay.bridge.getSnapshot();
  assert.deepEqual([hidden.hidden, hidden.phase, hidden.hostPresence], [true, "present", "present"]);
  assert.deepEqual(relay.calls, ["interactive:false"]);
  assert.equal(relay.bridge.canReenter(), true);
  assert.equal(support.canReconnect(operator, "relay"), true);
  assert.equal(support.operatorTermination(operator, "relay"), null);
  assert.deepEqual(support.hostChannelActivity(host, "relay"), openChannels);

  relay.setTimeoutMs(1);
  const stop = relay.bridge.requestStop();
  assert.ok(stop);
  assert.equal(relay.bridge.requestStop()?.id, stop.id);
  relay.bridge.retryStop();
  assert.deepEqual(relay.calls, ["interactive:false", ...effects]);
  assert.equal(relay.bridge.canReenter(), false);
  assert.equal(relay.bridge.acquireGrant("new-grant"), false);
  assert.equal(relay.bridge.acquirePowerHold("new-hold"), false);
  assert.equal(support.canReconnect(operator, "relay"), false);
  for (const kind of channels) {
    assert.throws(() => support.queueFrame(operator, "relay", kind), { code: "session-stopping" });
  }
  assert.throws(() => support.consumeConsent(operator, "relay", approval, supportAction),
    { code: "session-stopping" });

  await relay.delivered(...effects);
  const expiredAttempt = read("relay").state.hostOwner.attempt;
  assert.ok(expiredAttempt);
  assert.equal(support.operatorTermination(operator, "relay").state, "unreached");
  assert.equal(receipts("relay", stop.id), null);
  assert.deepEqual(relay.bridge.getSnapshot().stop?.pending, [
    "client", "host", "grant:" + relay.grantId, "powerHold:" + relay.holdId,
  ]);
  assert.equal(relay.ended(), 0);
  assert.equal(relay.canUpdate(), false);

  relay.setTimeoutMs();
  assert.equal(relay.bridge.retryStop(), true);
  assert.equal(relay.bridge.retryStop(), true);
  await relay.delivered("client", "host", "grant");
  const terminal = receipts("relay", stop.id);
  assert.ok(terminal);
  assert.notEqual(terminal.host, expiredAttempt);
  assert.equal(terminal.release, null);
  assert.deepEqual(relay.bridge.getSnapshot().stop?.pending, ["powerHold:" + relay.holdId]);
  assert.equal(relay.bridge.getSnapshot().phase, "ending");
  assert.equal(relay.canUpdate(), false);

  assert.equal(direct.bridge.getSnapshot().phase, "present");
  assert.equal(support.canReconnect(operator, "direct"), true);
  assert.deepEqual(support.hostChannelActivity(host, "direct"), openChannels);
  assert.deepEqual(support.consumeConsent(operator, "direct", directApproval, supportAction), { state: "consumed" });
  await assert.rejects(settle("direct", stop.id), { code: "not-found" });
  assert.equal(receipts("direct", stop.id), null);

  relay.release();
  await relay.delivered("hold");
  const released = receipts("relay", stop.id);
  assert.ok(released?.release);
  const ended = relay.bridge.getSnapshot();
  assert.equal(ended.phase, "ended");
  assert.equal(ended.hostPresence, "absent");
  assert.deepEqual(ended.stop?.receipts, {
    client: terminal.client, host: terminal.host,
    grants: { [relay.grantId]: terminal.grant },
    powerHolds: { [relay.holdId]: released.release },
  });
  assert.deepEqual([ended.temporaryGrants, ended.powerHolds], [[], []]);
  assert.equal(relay.canUpdate(), true);
  assert.equal(direct.canUpdate(), false);
  assert.equal(relay.bridge.canReenter(), false);
  assert.equal(support.canReconnect(operator, "relay"), false);
  assert.throws(() => fixture.connect("relay"), { code: "session-stopping" });

  assert.equal(relay.bridge.requestStop()?.id, stop.id);
  assert.equal(relay.bridge.retryStop(), false);
  assert.deepEqual(await settle("relay", stop.id), { id: stop.id, state: "terminated" });
  assert.deepEqual(receipts("relay", stop.id), released);
  assert.equal(relay.bridge.getSnapshot(), ended);
  assert.equal(relay.ended(), 1);
  assert.deepEqual(relay.calls, ["interactive:false", ...effects, ...effects]);
  assert.deepEqual(direct.calls, []);
  assert.equal(support.operatorTermination(operator, "direct"), null);

  const directStop = direct.bridge.requestStop();
  assert.ok(directStop);
  direct.release();
  await direct.delivered(...effects);
  assert.notEqual(direct.bridge.getSnapshot().stop?.receipts.host, terminal.host);
  assert.equal(direct.bridge.getSnapshot().phase, "ended");
  assert.equal(direct.ended(), 1);
  assert.equal(direct.canUpdate(), true);
  assert.equal(support.canReconnect(operator, "direct"), false);
});

test("a host exit receipt without a stop acknowledgement leaves the client ending", { timeout: 10_000 }, async t => {
  const server = clientSupportServer(t);
  const { fixture, support, read, receipts } = server;
  fixture.connect("relay");
  const relay = clientSession(server, "relay");
  assert.equal(relay.canUpdate(), false);

  await fixture.close("relay");
  const release = read("relay").state.hostRelease;
  assert.equal(release.instance, relay.holdId);
  assert.ok(release.release);
  assert.equal(relay.canUpdate(), false);
  const stop = relay.bridge.requestStop();
  assert.ok(stop);
  await relay.delivered(...effects);

  assert.equal(support.operatorTermination(operator, "relay").state, "unreached");
  assert.equal(receipts("relay", stop.id), null);
  const snapshot = relay.bridge.getSnapshot();
  assert.equal(snapshot.phase, "ending");
  assert.deepEqual(snapshot.stop?.endpoints, { client: "ending", host: "ending" });
  assert.deepEqual(snapshot.temporaryGrants, [relay.grantId]);
  assert.deepEqual(snapshot.powerHolds, [relay.holdId]);
  assert.equal(relay.canUpdate(), false);
  assert.equal(relay.bridge.canReenter(), false);
  assert.equal(support.canReconnect(operator, "relay"), false);
  assert.equal(relay.ended(), 0);
});
