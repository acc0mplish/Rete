import type { TerminalOwnershipController, TerminalWindow } from "./terminal-lifecycle.ts";
import { freezeBinding, type TerminalBinding } from "./terminal-ownership.ts";

export const TERMINAL_FIXTURE_SYMBOL = String.fromCodePoint(0x25c6);

export function openTerminalFixtureLink(
  lifecycle: TerminalOwnershipController,
  window: TerminalWindow,
  binding: TerminalBinding,
) {
  const owner = freezeBinding(binding);
  if (!lifecycle.permitsFixture(window, owner)) return null;
  const { port1, port2 } = new MessageChannel();
  let closed = false;
  let pending: ((receipt: string | null) => void) | undefined;
  const isActive = () => !closed && lifecycle.permitsFixture(window, owner);
  const settle = (receipt: string | null) => {
    const resolve = pending;
    pending = undefined;
    resolve?.(receipt);
  };
  const close = () => {
    if (closed) return;
    closed = true;
    unsubscribe();
    port1.onmessage = port2.onmessage = null;
    port1.onmessageerror = port2.onmessageerror = null;
    port1.close();
    port2.close();
    settle(null);
  };
  const unsubscribe = lifecycle.subscribe(() => {
    if (!isActive()) close();
  });
  port1.onmessageerror = port2.onmessageerror = close;
  port2.onmessage = ({ data }) => {
    if (!pending || !isActive() || data !== TERMINAL_FIXTURE_SYMBOL) {
      close();
      return;
    }
    port2.postMessage(TERMINAL_FIXTURE_SYMBOL);
  };
  port1.onmessage = ({ data }) => {
    if (!pending || !isActive() || data !== TERMINAL_FIXTURE_SYMBOL) {
      close();
      return;
    }
    settle(TERMINAL_FIXTURE_SYMBOL);
  };
  return Object.freeze({
    send(symbol: unknown): Promise<string | null> {
      if (!isActive() || pending || symbol !== TERMINAL_FIXTURE_SYMBOL) {
        return Promise.resolve(null);
      }
      return new Promise((resolve) => {
        pending = resolve;
        port1.postMessage(TERMINAL_FIXTURE_SYMBOL);
      });
    },
    close,
  });
}
