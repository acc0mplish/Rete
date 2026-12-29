// Only the isolated same-browser fixture installs this trusted binding.
// Revision correlates responses. The broker independently identifies the joining tab.
type Broker = (revision: number, sequence: number, challenge: string) => Promise<unknown>;
const interval = 250;
const timeout = 750;

export function watchGuestView(
  revision: number,
  deny: () => void,
  broker = (globalThis as typeof globalThis & { reteGuestCurrent?: Broker }).reteGuestCurrent,
) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function stop() {
    clearTimeout(timer);
    lifetime.abort();
  }
  async function check(sequence: number) {
    if (signal.aborted) return false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let cancel!: () => void;
    const expired = new Promise<false>(resolve => {
      cancel = () => resolve(false);
      signal.addEventListener("abort", cancel, { once: true });
      deadline = setTimeout(cancel, timeout);
    });
    let valid = false;
    try {
      const challenge = crypto.randomUUID();
      const start = performance.now();
      const reply = await Promise.race([expired, broker?.(revision, sequence, challenge)]);
      valid = reply === challenge && performance.now() - start < timeout;
    } catch {
      valid = false;
    } finally {
      clearTimeout(deadline);
      signal.removeEventListener("abort", cancel);
    }
    if (signal.aborted) return false;
    if (!valid) {
      stop();
      deny();
    }
    return valid;
  }
  async function poll() {
    if (await check(0) && !signal.aborted) timer = setTimeout(poll, interval);
  }
  timer = setTimeout(poll, interval);
  // A valid presentation challenge can itself be delayed in transit. Confirm the
  // same participation is still live after receiving it, without consuming twice.
  async function present(sequence: number) {
    return await check(sequence) && await check(0);
  }
  return { revision, stop, present };
}
