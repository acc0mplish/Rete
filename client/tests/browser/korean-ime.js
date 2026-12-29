import { RemoteInput } from "../../src/lib/input.ts";

let active;

export async function setup() {
  if (active) throw new Error("Korean IME fixture is already mounted");

  const screen = document.createElement("div");
  screen.className = "remote-screen";
  screen.tabIndex = 0;
  document.body.append(screen);

  const events = [];
  try {
    const input = new RemoteInput(screen, () => true, (batch) => {
      events.push(...batch);
    }, undefined, "Remote application input");
    active = { screen, input, events };
    window.addEventListener("pagehide", dispose, { once: true });

    input.interactive = true;
    input.focus();

    // Let RemoteInput send any queued startup events before opening capture.
    await Promise.resolve();
    const field = screen.querySelector(".remote-ime");
    if (!field || field.readOnly || document.activeElement !== field
      || document.hidden || !document.hasFocus()) {
      throw new Error("Remote IME field is not ready in the active fixture page");
    }
    events.length = 0;
  } catch (error) {
    if (active?.screen === screen) dispose();
    else screen.remove();
    throw error;
  }
}

export function drain() {
  if (!active) throw new Error("Korean IME fixture is not mounted");
  return active.events.splice(0);
}

export function dispose() {
  if (!active) return;
  const { screen, input } = active;
  active = undefined;
  window.removeEventListener("pagehide", dispose);
  input.dispose();
  screen.remove();
}
