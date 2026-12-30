export async function exerciseSessionSupport(store, check) {
  const fixture = (id, epoch = 1) => {
    let generation = epoch;
    return {
      id, kind: "desktop", server: "relay.invalid", code: "100001", hostKey: "synthetic-host",
      sid: 7, state: "live", mode: "desktop", initialMode: "desktop", viewOnly: false,
      settings: null, zoom: 1, scaleMode: "fit", displays: [{ index: 0, name: "Main" }],
      shown: [0], currentDisplay: 0, allDisplays: false,
      get transportEpoch() { return generation; },
      reconnect() { generation++; },
      held: false, hidden: false, foreground: false, releases: 0, disposed: 0,
      setTabHidden(hidden) {
        this.hidden = hidden;
        if (hidden && this.held) { this.held = false; this.releases++; }
      },
      setVisible() {},
      setForeground(foreground) { this.foreground = foreground; },
      dispose() { this.disposed++; },
    };
  };
  function callbacks() {
    const pending = new Map();
    const calls = [];
    const defer = key => call => {
      calls.push({ key, call });
      return new Promise(resolve => pending.set(key, resolve));
    };
    return {
      options: { enabled: true, callbacks: {
        clientStop: defer("client"), hostStop: defer("host"),
        releaseGrant: ({ grantId, ...call }) => defer("grant:" + grantId)(call),
        releasePowerHold: ({ powerHoldId, ...call }) => defer("hold:" + powerHoldId)(call),
      } },
      calls,
      async receipt(key, value) {
        check(pending.has(key), "Missing controlled callback " + key);
        pending.get(key)(value);
        pending.delete(key);
        await Promise.resolve();
        await Promise.resolve();
      },
    };
  }

  const managed = fixture("managed");
  const personal = fixture("personal");
  const local = callbacks();
  store.add(managed);
  check(!store.bindSessionSupport(managed, { ...local.options, enabled: false }), "Explicit opt-in required");
  const resources = store.bindSessionSupport(managed, local.options);
  check(resources && resources.acquireGrant("grant") && resources.acquirePowerHold("hold"), "Register resources");
  check(!store.bindSessionSupport(managed, local.options), "Duplicate registration refused");
  const present = store.getSessionSupport(managed);
  check(Object.isFrozen(present) && present === store.getSessionSupport(managed), "Stable frozen accessor");
  managed.held = true;
  store.add(personal);
  check(managed.hidden && managed.releases === 1 && local.calls.length === 0, "Switch releases input");
  store.setView(managed.id);
  check(managed.foreground && !managed.hidden && !store.getSessionSupport(managed).hidden, "Switch back");
  managed.held = true;
  store.setConsoleHidden(true);
  check(managed.hidden && managed.releases === 2 && local.calls.length === 0, "Console hide releases input");
  store.setConsoleHidden(false);
  check(managed.foreground && !managed.hidden, "Console show restores presentation");
  managed.held = true;
  store.parkTab(managed);
  check(managed.releases === 3 && store.get().parkedTabs.includes(managed), "Park releases input");
  check(store.getSessionSupport(managed).hostPresence === "present" && local.calls.length === 0, "Park preserves support");
  store.setView(managed.id);
  check(managed.foreground, "Restore managed session while present");
  store.parkTab(managed);
  store.remove(managed.id);
  store.remove(managed);
  check(local.calls.length === 4, "Exactly four stop obligations");
  check(local.calls.every(({ call }) => call.target.transportEpoch === 1 && Object.isFrozen(call.target)), "Pinned callback owner");
  store.restoreTab(managed);
  store.setView(managed.id);
  check(!managed.foreground && store.get().parkedTabs.includes(managed), "Stop blocks restore");
  await local.receipt("client", undefined);
  await local.receipt("host", "synthetic-host-receipt");
  await local.receipt("grant:grant", "synthetic-grant-receipt");
  await local.receipt("hold:hold", "synthetic-hold-receipt");
  const ending = store.getSessionSupport(managed);
  check(ending.phase === "ending" && ending.stop.pending.join() === "client", "Missing client receipt blocks removal");
  store.remove(managed);
  check(local.calls.length === 5 && local.calls.at(-1).key === "client", "Retry only missing receipt");
  await local.receipt("client", { receipt: "synthetic-client-receipt" });
  check(!store.get().sessions.includes(managed) && !store.get().parkedTabs.includes(managed) &&
    !store.getSessionSupport(managed) && managed.disposed === 0, "Receipt-driven store cleanup");
  check(ending.stop.receipts.client === null && present.phase === "present", "Prior snapshots stay unchanged");
  store.remove(personal.id);
  check(personal.disposed === 1 && !store.getSessionSupport(personal), "Personal disposal unchanged");

  const previous = fixture("shared");
  const other = fixture("other");
  const current = fixture(previous.id, 2);
  const closing = callbacks();
  const active = callbacks();
  store.add(previous);
  check(store.bindSessionSupport(previous, closing.options), "Bind previous A");
  store.remove(previous);
  store.add(other);
  store.add(current);
  check(store.bindSessionSupport(current, active.options), "Bind replacement A");
  current.held = true;
  const recent = store.get().recent;
  await closing.receipt("client", "previous-client");
  await closing.receipt("host", "previous-host");
  check(!store.get().sessions.includes(previous) && !store.getSessionSupport(previous) &&
    closing.calls.length === 2, "Completed close removes only previous A");
  check(store.get().view === current.id && current.foreground && !other.foreground &&
    current.held && !current.hidden && current.releases === 0 && active.calls.length === 0 &&
    store.getSessionSupport(current).hostPresence === "present", "Replacement A keeps input and focus");
  check(store.get().recent === recent, "Previous A cannot populate recent over replacement");
  store.remove(current);
  await active.receipt("host", "current-host");
  await active.receipt("client", "current-client");
  store.remove(other);

  for (const closeFirst of [false, true]) {
    const prior = fixture("park-shared");
    const b = fixture("active-b");
    const next = fixture(prior.id, 2);
    const priorStop = callbacks();
    const nextStop = callbacks();
    store.add(prior);
    check(store.bindSessionSupport(prior, priorStop.options), "Bind pending owner");
    store.remove(prior);
    store.add(b);
    store.add(next);
    check(store.bindSessionSupport(next, nextStop.options), "Bind new owner");
    next.held = true;
    store.parkTab(next);
    check(store.get().parkedTabs.includes(next) && !store.get().parkedTabs.includes(prior) &&
      store.get().view === "home" && !next.foreground && next.hidden && !next.held &&
      next.releases === 1 && !nextStop.calls.length, "Park exact replacement and release input");
    store.setView(b.id);
    store.setView(next.id);
    store.remove(next.id);
    check(store.get().parkedTabs.includes(next) && b.foreground && !nextStop.calls.length &&
      priorStop.calls.length === 2, "Ambiguous actions leave both owners alone");
    store.restoreTab(next);
    check(!store.get().parkedTabs.includes(next) && !next.foreground && b.foreground,
      "Exact restore returns replacement to strip only");
    store.setView(next.id);
    check(b.foreground && !next.foreground, "Ambiguous focus denied after strip restore");
    store.parkTab(next);
    const closeNext = async () => {
      store.remove(next);
      await nextStop.receipt("client", "next-client");
      await nextStop.receipt("host", "next-host");
      check(!store.get().sessions.includes(next) && !store.get().parkedTabs.includes(next) &&
        store.get().recent[0]?.name === next.hostName && b.foreground, "Close exact replacement");
    };
    next.hostName = "new owner";
    if (closeFirst) await closeNext();
    const beforeCleanup = store.get().recent;
    await priorStop.receipt("client", "prior-client");
    await priorStop.receipt("host", "prior-host");
    check(!store.get().sessions.includes(prior) && store.get().view === b.id && b.foreground &&
      store.get().recent === beforeCleanup, "Late cleanup preserves B and recent history");
    if (!closeFirst) {
      check(store.get().parkedTabs.includes(next) && !next.foreground && next.releases === 1,
        "Late cleanup leaves replacement parked");
      store.setView(next.id);
      check(next.foreground && !next.hidden && !b.foreground, "Unique owner can regain focus");
      store.setView(b.id);
      await closeNext();
    }
    store.remove(b);
  }

  const old = fixture("duplicate");
  const replacement = fixture(old.id, 2);
  const delayed = callbacks();
  store.add(old);
  check(store.bindSessionSupport(old, delayed.options).acquirePowerHold("old-hold"), "Register old hold");
  store.remove(old);
  old.reconnect();
  store.add(replacement);
  check(store.bindSessionSupport(replacement, callbacks().options), "Register exact replacement");
  store.remove(replacement.id);
  check(replacement.foreground && delayed.calls.length === 3, "Ambiguous ID cannot select a stop target");
  const fresh = store.getSessionSupport(replacement);
  await delayed.receipt("client", "old-client-receipt");
  await delayed.receipt("host", "old-host-receipt");
  await delayed.receipt("hold:old-hold", "old-hold-release");
  const stale = store.getSessionSupport(old);
  check(stale.stop.pending.join() === "client,host" && stale.powerHolds.length === 0, "Only old resource release accepted");
  check(store.get().sessions.includes(replacement) && store.getSessionSupport(replacement).binding === fresh.binding &&
    store.getSessionSupport(replacement).hostPresence === "present", "Replacement untouched");
  store.remove(old);
  check(delayed.calls.length === 3 && replacement.disposed === 0, "Exact object removal cannot retry stale endpoints");
}
