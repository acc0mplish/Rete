import { openSyntheticRoomControl } from "./room-control.mjs";

// Match the fixed synthetic 192x128 room display surface.
const WIDTH = 192;
const HEIGHT = 128;
export const ROOM_LOCAL_CANVAS = Object.freeze({ width: WIDTH, height: HEIGHT });

function dataField(descriptor) {
  return descriptor !== undefined &&
    Object.hasOwn(descriptor, "value") &&
    !Object.hasOwn(descriptor, "get") && !Object.hasOwn(descriptor, "set") &&
    descriptor.enumerable === true &&
    descriptor.writable === false &&
    descriptor.configurable === false;
}

function readPointer(value) {
  try {
    if (value === null || typeof value !== "object" || !Object.isFrozen(value)) return;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== 2 || !Object.hasOwn(value, "x") || !Object.hasOwn(value, "y")) return;
    const x = Object.getOwnPropertyDescriptor(value, "x");
    const y = Object.getOwnPropertyDescriptor(value, "y");
    if (!dataField(x) || !dataField(y)) return;
    const px = x.value;
    const py = y.value;
    if (!Number.isSafeInteger(px) || !Number.isSafeInteger(py) ||
        px < 0 || px >= WIDTH || py < 0 || py >= HEIGHT) return;
    return Object.freeze({ x: px, y: py });
  } catch {
    return;
  }
}

function createRoomLocalInput(control) {
  const pixels = new Uint8Array(WIDTH * HEIGHT);
  let pointer = null;
  let deliveries = 0;

  function move(membership, sequence, point) {
    const next = readPointer(point);
    if (!next) return false;
    // The registry refreshes authority and records one admission before this
    // synchronous in-memory delivery. Nothing user-controlled runs after it.
    if (!control.admitTestAction(membership, sequence)) return false;
    if (pointer) pixels[pointer.y * WIDTH + pointer.x] = 0;
    pixels[next.y * WIDTH + next.x] = 1;
    pointer = next;
    deliveries += 1;
    return true;
  }

  function canvas() {
    return Object.freeze({ width: WIDTH, height: HEIGHT, pointer, deliveries });
  }

  return Object.freeze({
    move,
    canvas,
    join: control.join,
    propose: control.propose,
    approve: control.approve,
    canControl: control.canControl,
    remove: control.remove,
    updateGates: control.updateGates,
    demoteAll: control.demoteAll,
    close: control.close,
    timeline: control.timeline,
    history: control.history,
    hostHistory: control.hostHistory,
  });
}

export function openSyntheticRoomInput(options) {
  const control = openSyntheticRoomControl(options);
  return control ? createRoomLocalInput(control) : undefined;
}
