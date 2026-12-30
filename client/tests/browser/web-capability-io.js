export const mediaCalls = [];
let pad = null;

Object.defineProperty(navigator, "mediaDevices", {
  value: Object.freeze({
    async getUserMedia(constraints) {
      mediaCalls.push(constraints);
      throw new DOMException("Synthetic permission denial", "NotAllowedError");
    },
    async getDisplayMedia() {
      throw new Error("Display capture is outside the fixture");
    },
  }),
});
Object.defineProperty(navigator, "getGamepads", { value: () => pad ? [pad] : [] });

export function setPad(pressed) {
  const before = pad;
  pad = pressed === null ? null : {
    id: "Synthetic pad", index: 0, connected: true, mapping: "standard",
    axes: [0, 0, 0, 0],
    buttons: Array.from({ length: 17 }, (_, index) => ({
      value: index === 0 && pressed ? 1 : 0,
      pressed: index === 0 && pressed,
    })),
  };
  // The production hub polls synchronously on a connection change.
  if (Boolean(before) !== Boolean(pad)) {
    window.dispatchEvent(new Event(pad ? "gamepadconnected" : "gamepaddisconnected"));
  }
}
