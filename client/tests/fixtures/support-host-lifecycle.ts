import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { createSyntheticSupportBridge, type SupportStopCall } from "../../src/lib/session-support-bridge.ts";
import { clientSupportServer } from "../../../integration/management/tests/support-client-session.mjs";
import { matchesUpdatePreflight } from "../../../integration/management/registry/update-preflight.mjs";
import { syntheticUpdateRoster, updateTarget } from "../../../integration/management/registry/update-preview.mjs";
import { updatePreflightFixture } from "../../../integration/management/tests/update-package-fixture.mjs";

type Server = ReturnType<typeof clientSupportServer>;

export function clientSession(server: Server, id: "direct" | "relay") {
  const { fixture, read, receipts, settle, start } = server;
  const { binding, state } = read(id);
  const holdId = state.hostOwner.instance;
  const calls: string[] = [];
  const results = new Map<string, Promise<unknown>>();
  const release = Promise.withResolvers<void>();
  const target = {
    id, kind: "desktop", server: "synthetic.invalid", code: id, hostKey: binding.hostId,
    sid: id === "relay" ? 1 : 2, transportEpoch: 1,
    setInteractive(value: boolean) { calls.push("interactive:" + value); },
  };
  let timeoutMs: number | undefined;
  let settlement: ReturnType<Server["settle"]> | undefined;
  let ended = 0;
  const updateDevice = updateTarget(syntheticUpdateRoster()[id === "relay" ? 0 : 1]);

  function canUpdate() {
    const confirmation = { id: "support-hold-check-" + id, targets: [updateDevice] };
    return matchesUpdatePreflight(confirmation, ({ checkedAt }: { checkedAt: number }) => {
      const evidence = updatePreflightFixture(confirmation, checkedAt);
      const current = read(id).state;
      // The update seam consumes a synthetic busy sample backed by the original host claim.
      evidence.targets[0].busy = current.hostOwner !== undefined ||
        current.hostRelease?.instance !== holdId || !current.hostRelease.release ||
        !receipts(id, current.stop?.id)?.release;
      return evidence;
    }, 10);
  }

  function callback(
    kind: string, call: SupportStopCall,
    select: (evidence: NonNullable<ReturnType<Server["receipts"]>>) => unknown,
  ) {
    calls.push(kind);
    const result = (async () => {
      assert.equal(bridge.canReenter(), false);
      assert.deepEqual(call.target, {
        id, kind: target.kind, server: target.server, code: target.code, hostKey: target.hostKey,
        sid: target.sid, transportEpoch: target.transportEpoch,
      });
      const { id: stopId } = call.stop;
      if (!settlement) {
        settlement = settle(id, stopId, { timeoutMs }).finally(() => { settlement = undefined; });
      }
      const outcome = await settlement;
      assert.equal(outcome.id, stopId);
      if (outcome.state !== "terminated") return undefined;
      const evidence = receipts(id, stopId);
      assert.ok(evidence);
      return select(evidence);
    })();
    results.set(kind, result);
    return result;
  }

  const bridge = createSyntheticSupportBridge(target, {
    enabled: true, requireCurrentEndpoints: true, createStopId: () => start(id),
    callbacks: {
      clientStop: call => callback("client", call, evidence => evidence.client),
      hostStop: call => callback("host", call, evidence => evidence.host),
      releaseGrant: call => callback("grant", call, evidence => {
        assert.equal(call.grantId, binding.grant.id);
        return evidence.grant;
      }),
      releasePowerHold: call => callback("hold", call, async () => {
        assert.equal(call.powerHoldId, holdId);
        await release.promise;
        assert.equal(canUpdate(), false);
        await fixture.close(id);
        const evidence = receipts(id, call.stop.id);
        assert.ok(evidence?.release);
        assert.equal(canUpdate(), true);
        return evidence.release;
      }),
    },
  });
  bridge.subscribe(() => { if (bridge.getSnapshot().phase === "ended") ended++; });
  assert.equal(bridge.acquireGrant(binding.grant.id), true);
  assert.equal(bridge.acquirePowerHold(holdId), true);

  return {
    bridge, calls, canUpdate, grantId: binding.grant.id, holdId, release: release.resolve,
    ended: () => ended,
    setTimeoutMs(value?: number) { timeoutMs = value; },
    async delivered(...kinds: string[]) {
      await Promise.all(kinds.map(kind => {
        const result = results.get(kind);
        assert.ok(result, kind);
        return result;
      }));
      await setImmediate();
    },
  };
}
