const surface = document.querySelector("#stylus-surface");

if (typeof __RETE_STYLUS_SYNTHETIC__ !== "undefined"
  && __RETE_STYLUS_SYNTHETIC__ === true
  && location.origin === "http://stylus.test") {
  const { attachStylusSurface } = await import("../../src/lib/stylus-session.ts");
  let gate = {
    compiled: true, runtimeEnabled: true, surfaceApproved: true,
    pointerEventsSupported: true, deviceSupported: true, connection: {},
    host: "windows", policyAllowed: true, entitled: true, moduleNegotiated: true,
  };
  const session = attachStylusSurface(surface, gate);
  let mouseEvents = 0;
  surface.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse") mouseEvents++;
  });
  function createPointer(type, overrides) {
    const { left, top } = surface.getBoundingClientRect();
    return new PointerEvent(type, {
      bubbles: true, cancelable: true, pointerType: "pen", pointerId: 11,
      button: type === "pointerdown" ? 0 : -1, buttons: type === "pointerup" ? 0 : 1,
      clientX: left + 25, clientY: top + 20, pressure: 0.5, tiltX: -30, tiltY: 45,
      ...overrides,
    });
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
  let saved;
  globalThis.stylusFixture = {
    update(overrides) {
      gate = { ...gate, ...overrides };
      session.updateGate(gate);
      return session.reason();
    },
    dispatch(type, overrides = {}, target = surface) {
      saved = createPointer(type, overrides);
      return target.dispatchEvent(saved);
    },
    tick,
    async checkQueued(equal) {
      for (const [block, next, host] of [
        [{ policyAllowed: false }, { policyAllowed: true }, "linux"],
        [{ moduleNegotiated: false }, { moduleNegotiated: true }, "linux"],
        [null, { connection: {} }, "linux"],
        [null, { host: "windows" }, "windows"],
      ]) {
        const before = this.records();
        if (block) this.update(block);
        await tick();
        const queued = createPointer("pointerdown");
        await tick();
        equal(this.update(next), null);
        surface.dispatchEvent(queued);
        equal(this.records(), before);
        await tick();
        this.dispatch("pointerdown");
        this.dispatch("pointerup");
        equal(this.records().slice(before.length).map((entry) => [entry.host, entry.phase]),
          [[host, "down"], [host, "up"]]);
      }
      equal(this.update({ host: "linux" }), null);
    },
    replay() { return surface.dispatchEvent(saved); },
    records: session.readMetadata,
    dispose: session.dispose,
    mouseEvents: () => mouseEvents,
  };
}
