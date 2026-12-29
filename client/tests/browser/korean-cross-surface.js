import { RemoteInput } from "../../src/lib/input.ts";

let active;

function mount() {
  if (active) throw new Error("Korean cross-surface fixture is already mounted");
  const screen = document.createElement("div");
  screen.className = "remote-screen";
  screen.tabIndex = 0;
  document.body.append(screen);
  const events = [];
  const input = new RemoteInput(screen, () => true, (batch) => {
    events.push(...batch);
  }, undefined, "Remote application input");
  active = { screen, input, events };
  return screen;
}

export async function setup() {
  if (active) throw new Error("Korean cross-surface fixture is already mounted");
  const screen = mount();
  try {
    window.addEventListener("pagehide", dispose, { once: true });
    active.input.interactive = true;
    active.input.focus();

    // Let RemoteInput send any queued startup events before opening capture.
    await Promise.resolve();
    const field = screen.querySelector(".remote-ime");
    if (!field || field.readOnly || document.activeElement !== field
      || document.hidden || !document.hasFocus()) {
      throw new Error("Remote IME field is not ready in the active fixture page");
    }
    active.field = field;
    active.events.length = 0;
  } catch (error) {
    dispose();
    throw error;
  }
}

export function field() {
  if (!active) throw new Error("Korean cross-surface fixture is not mounted");
  return active.field;
}

export function drain() {
  if (!active) throw new Error("Korean cross-surface fixture is not mounted");
  return active.events.splice(0);
}

// Simulates a screen/display switch that resets the input surface in place.
export function reset() {
  if (!active) throw new Error("Korean cross-surface fixture is not mounted");
  active.input.reset();
}

export function setInteractive(value) {
  if (!active) throw new Error("Korean cross-surface fixture is not mounted");
  active.input.interactive = value;
  if (value) active.input.focus();
}

// Dispatches untrusted browser events for notification-order checks.
export async function dispatch(ops) {
  if (!active) throw new Error("Korean cross-surface fixture is not mounted");
  const field = active.field;
  for (const [kind, value, second] of ops) {
    if (kind === "start") {
      field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    } else if (kind === "end") {
      field.dispatchEvent(new CompositionEvent("compositionend", { data: value, bubbles: true }));
    } else if (kind === "deliver") {
      // Urgent text flushes in a microtask. Stay within the same browser task.
      await Promise.resolve();
    } else if (kind === "reset-refocus") {
      reset();
      field.blur();
      field.focus();
    } else if (kind === "input") {
      field.value = value;
      field.dispatchEvent(new InputEvent("input", {
        inputType: "insertText", data: value, bubbles: true,
      }));
    } else if (kind === "shortcut") {
      for (const type of ["keydown", "keyup"]) field.dispatchEvent(new KeyboardEvent(type, {
        key: value, code: second, ctrlKey: true, bubbles: true, cancelable: true,
      }));
    }
  }
}

export function dispose() {
  if (!active) return;
  const { screen, input } = active;
  active = undefined;
  window.removeEventListener("pagehide", dispose);
  input.dispose();
  screen.remove();
}
