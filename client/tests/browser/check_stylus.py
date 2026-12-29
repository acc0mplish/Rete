"""Check the isolated stylus adapter with synthetic Chrome PointerEvents."""

import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://stylus.test"
VITE_BUNDLE = """
import { build } from "vite";

const cacheDir = process.argv[1];
const bundles = {};
for (const enabled of [false, true]) {
  const { output } = await build({
    configFile: false, envFile: false, publicDir: false, cacheDir, logLevel: "silent",
    define: { __RETE_STYLUS_SYNTHETIC__: JSON.stringify(enabled) },
    build: { write: false, target: "es2023",
      rolldownOptions: { input: "tests/browser/stylus.js" } },
  });
  const chunks = output.filter((item) => item.type === "chunk");
  const modules = chunks.flatMap((chunk) => Object.keys(chunk.modules));
  for (const name of ["stylus.ts", "stylus-session.ts"]) {
    if (modules.some((id) => id.endsWith("/src/lib/" + name)) !== enabled) {
      throw new Error("Unexpected adapter module inclusion: " + name);
    }
  }
  if (!enabled && chunks.length !== 1) throw new Error("Disabled fixture emitted extra chunks");
  const entry = chunks.find((chunk) => chunk.isEntry);
  bundles[String(enabled)] = { entry: "/" + entry.fileName,
    scripts: Object.fromEntries(chunks.map((chunk) => ["/" + chunk.fileName, chunk.code])),
  };
}
process.stdout.write(JSON.stringify(bundles));
"""
HTML = """<!doctype html>
<html lang="en">
<meta charset="utf-8">
<link rel="icon" href="data:,">
<title>Stylus fixture</title>
<style>
  #stylus-surface {
    width: 100px;
    height: 80px;
    outline: 1px solid var(--klic-component-block-color-control-border, GrayText);
    background: var(--klic-component-block-color-surface, Canvas);
  }
</style>
<div id="stylus-surface" aria-label="Synthetic stylus surface"><span>Pen fixture</span></div>
<script type="module" src="/fixture.js"></script>
"""
CSP = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'none'"


async def exercise(browser, bundle, enabled):
    context = await browser.new_context(service_workers="block")
    context.set_default_timeout(5_000)
    failures = []
    scripts = bundle["scripts"]

    async def serve(route):
        request = route.request
        url = request.url
        if request.method == "GET" and url == ORIGIN + "/":
            await route.fulfill(content_type="text/html",
                                body=HTML.replace("/fixture.js", bundle["entry"]),
                                headers={"Content-Security-Policy": CSP})
        elif request.method == "GET" and url.startswith(ORIGIN + "/") and url[len(ORIGIN):] in scripts:
            await route.fulfill(content_type="text/javascript", body=scripts[url[len(ORIGIN):]])
        else:
            failures.append(url)
            await route.abort()

    async def reject_socket(socket):
        failures.append(socket.url)
        await socket.close()

    try:
        await context.route("**/*", serve)
        await context.route_web_socket("**/*", reject_socket)
        page = await context.new_page()
        page.on("pageerror", lambda error: failures.append(str(error)))
        await page.goto(ORIGIN + "/")
        if enabled:
            await page.wait_for_function("globalThis.stylusFixture !== undefined")
            assert await page.evaluate(EXERCISE) == "stylus fixture checked"
        else:
            assert await page.evaluate("globalThis.stylusFixture === undefined")
        assert not failures, failures
    finally:
        await context.close()


EXERCISE = """async () => {
  const { dispatch, replay, records, update, dispose, mouseEvents } = stylusFixture;
  function equal(actual, expected) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(JSON.stringify({ actual, expected }));
    }
  }
  equal(dispatch("pointerdown", { pointerType: "mouse" }), true);
  equal(mouseEvents(), 1);
  dispatch("pointerdown", { pointerType: "touch" });
  dispatch("pointerdown", {}, document.body);
  dispatch("pointerdown", {}, document.querySelector("#stylus-surface span"));
  equal(records(), []);

  equal(dispatch("pointerdown"), true);
  replay();
  dispatch("pointerdown");
  dispatch("pointermove", { pointerId: 22 });
  document.querySelector("#stylus-surface").style.width = "200px";
  dispatch("pointermove", { pressure: 0.75, tiltX: 15, tiltY: -60, buttons: 3 });
  replay();
  dispatch("pointerup");
  dispatch("pointermove");
  equal(records().map((entry) => entry.phase), ["down", "move", "up"]);
  equal(records()[1], { host: "windows", gesture: 1, phase: "move",
    sample: { x: 0.25, y: 0.25, pressure: 0.5625, tiltX: 15, tiltY: -60,
      buttons: 3, contact: true } });
  equal(records()[2].sample.contact, false);
  equal(records()[2].sample.pressure, 0);

  equal(update({ host: "unsupported" }), "host-unsupported");
  equal(dispatch("pointerdown"), true);
  equal(dispatch("pointerdown", { pointerType: "mouse" }), true);
  equal(mouseEvents(), 2);
  equal(records().length, 3);
  equal(update({ host: "linux", deviceSupported: false }), "device-unsupported");
  dispatch("pointerdown");
  equal(records().length, 3);
  equal(update({ deviceSupported: true }), null);

  await stylusFixture.checkQueued(equal);
  let gesture = 5;
  for (const [finish, reason] of [
    [() => dispatch("pointercancel"), "pointer-cancel"],
    [() => dispatch("pointerleave"), "pointer-left"],
    [() => dispatch("lostpointercapture"), "capture-lost"],
    [() => dispatch("pointermove", { clientX: -1 }), "invalid-sample"],
    [() => update({ policyAllowed: false }), "policy-withdrawn"],
    [() => update({ moduleNegotiated: false }), "module-withdrawn"],
    [() => update({ connection: {} }), "connection-changed"],
    [() => window.dispatchEvent(new Event("blur")), "window-blur"],
    [dispose, "disposed"],
  ]) {
    await stylusFixture.tick();
    dispatch("pointerdown");
    finish();
    dispatch("pointerup");
    update({ policyAllowed: true, moduleNegotiated: true });
    dispatch("pointermove");
    equal(records().slice(-2).map((entry) => entry.phase), ["down", "cancel"]);
    equal(records().at(-1), { host: "linux", gesture: ++gesture, phase: "cancel", reason });
  }
  dispatch("pointerdown");
  dispose();
  equal(records().length, 3 + (gesture - 1) * 2);
  return "stylus fixture checked";
}"""


async def run():
    with TemporaryDirectory(prefix="rete-stylus-") as directory:
        env = {key: directory for key in ("HOME", "USERPROFILE", "TMPDIR")}
        env["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", VITE_BUNDLE, directory,
            env=env, cwd=CLIENT, stdout=asyncio.subprocess.PIPE,
        )
        try:
            raw, _ = await asyncio.wait_for(process.communicate(), 30)
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
        assert process.returncode == 0 and raw, "Vite stylus fixture bundle failed"
        bundles = json.loads(raw)
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=env, timeout=5_000,
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
                      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
            )
            try:
                for enabled in (False, True):
                    await asyncio.wait_for(exercise(browser, bundles[str(enabled).lower()], enabled), 20)
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: isolated stylus metadata, withdrawal, and compile exclusion")
