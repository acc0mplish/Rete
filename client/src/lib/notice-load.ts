export async function loadNoticeText(signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();

  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener("abort", abort, { once: true });
  const timeout = globalThis.setTimeout(abort, 10_000);

  try {
    const response = await fetch(new URL("./rete-package-notices.html", window.location.href), {
      mode: "same-origin",
      redirect: "error",
      cache: "no-store",
      credentials: "omit",
      signal: controller.signal,
    });
    controller.signal.throwIfAborted();
    if (!response.ok) throw new Error("Package notices unavailable");

    const body = await response.text();
    controller.signal.throwIfAborted();
    return body;
  } finally {
    globalThis.clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
  }
}
