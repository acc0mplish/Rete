"""Exercise PRD-441 in isolated Chromium with synthetic settings and loopback assets."""
import asyncio, os, sys
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory
CLIENT = Path(__file__).resolve().parents[2]
WAIT = 5_000
VITE_SERVER = r"""
import { createServer } from "node:http";
import { build } from "vite";
const routes = "\0virtual:rete-module-routes", backend = "\0backup-fixture-desktop";
const result = await build({
  configFile: false, envFile: false, publicDir: false, logLevel: "silent", cacheDir: process.argv[1],
  css: { postcss: { plugins: [] } }, oxc: { jsx: { runtime: "automatic" } },
  define: { "import.meta.env.RETE_DESKTOP": true, "import.meta.env.VITE_RETE_BACKUP": '"1"' },
  plugins: [{ name: "settings-backup-fixture", enforce: "pre",
    resolveId(id, importer) {
      if (id === "virtual:rete-module-routes") return routes;
      if (importer?.endsWith("/lib/api.ts") && ["./backend/web", "./backend/tauri"].includes(id)) return backend;
    },
    load(id) {
      if (id === routes) return 'export const BUILD_PROFILE = "full", EXCLUDED_MODULE_IDS = [], ACTIVE_MODULE_ROUTES = [];';
      if (id === backend) return 'export const tauriBackend = () => (window.backupDesktopFixture = { kind: "desktop" }); export const webBackend = () => { throw Error("Unexpected web backend"); };';
    } }],
  build: { write: false, cssCodeSplit: false, modulePreload: false, assetsInlineLimit: () => true,
    rolldownOptions: { input: "tests/browser/settings-backup.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" } } },
});
const files = new Map(result.output.map(item => ["/" + item.fileName, item.type === "chunk" ? item.code : item.source]));
if (!files.has("/fixture.js") || !files.has("/fixture.css")) throw Error("Missing backup bundle");
files.set("/", '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">' +
  '<div id="root"></div><script type="module" src="/fixture.js"></script>');
const types = { "/": "text/html", "/fixture.js": "text/javascript", "/fixture.css": "text/css" };
const server = createServer((req, res) => {
  if (req.method !== "GET" || req.headers.host !== "127.0.0.1:" + server.address().port ||
      req.headers.cookie || req.headers.authorization || !Object.hasOwn(types, req.url)) {
    return res.writeHead(403).end();
  }
  res.writeHead(200, { "Content-Type": types[req.url] + "; charset=utf-8", "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; " +
      "img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; " +
      "sandbox allow-scripts allow-same-origin allow-downloads",
  }).end(files.get(req.url));
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
"""
def require(condition, label):
    if not condition: raise RuntimeError(label)
class FixtureCheckError(Exception): pass
async def exercise(context, origin, root, lang, width, expect):
    pending, violations, console, downloads = set(), [], [], []
    async def restrict(route):
        if route.request.method == "GET" and route.request.url in pending:
            pending.remove(route.request.url)
            return await route.continue_()
        violations.append(True)
        await route.abort()
    async def reject_socket(route):
        violations.append(True)
        await route.close()
    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    other, page = await context.new_page(), await context.new_page()
    for tab in (other, page):
        pending.update(origin + path for path in ("/", "/fixture.js", "/fixture.css"))
        tab.set_default_timeout(WAIT)
        tab.on("pageerror", lambda _: violations.append(True))
        tab.on("console", lambda message: console.append((message.type, message.text)))
        tab.on("download", lambda download: downloads.append(download))
        await tab.goto(origin + "/", timeout=WAIT)
        require(not pending, "Incomplete tab assets")
    data = await page.evaluate("() => { const {copy, forbidden, passphrase, wrong} = backupFixture; return {copy, forbidden, passphrase, wrong}; }")
    title, review_title, ready, failed, invalid, stale, applied = data["copy"][lang]
    panel, act = page.get_by_test_id("settings-backup"), page.evaluate
    def control(name): return panel.get_by_test_id("backup-" + name)
    async def no_writes(): require(await act("() => backupFixture.noWrites()"), "Unexpected settings write")
    async def review(selected, password):
        await control("file").set_input_files(selected)
        await control("passphrase").fill(password)
        await control("review").click()
    async def preview():
        await review(path, data["passphrase"])
        await expect(control("preview")).to_contain_text(review_title)
        await expect(control("unmatched")).to_contain_text("(1)")
        await expect(control("device-0")).to_contain_text("75%")
        await expect(control("device-1")).to_have_count(0)
        await expect(control("confirm")).to_be_disabled()
        await no_writes()
        await control("replace-toolbar").check()
        await control("replace-device-0").check()
        await no_writes()
        require(await act("(width) => backupFixture.clean(width)", width), "Preview overflow or leakage")
    require(await act("(lang) => backupFixture.prepare(lang, true)", lang), "Source setup")
    await expect(panel).to_have_attribute("lang", lang)
    await expect(control("toggle")).to_have_text(title)
    await control("toggle").click()
    await control("passphrase").fill(data["passphrase"])
    async with page.expect_download(timeout=WAIT) as event:
        await control("download").click()
    download = await event.value
    require(download.suggested_filename == "rete-settings.retebackup", "Download filename")
    path = root / f"{lang}.retebackup"
    await download.save_as(path)
    await expect(control("status")).to_contain_text(ready)
    await no_writes()
    blob = path.read_bytes()
    require(blob.startswith(b"RETEBACK\x01") and b'"toolbar"' not in blob, "Encrypted envelope")
    require(await act("(bytes) => backupFixture.contentsAreScoped(bytes)", list(blob)), "Backup metadata scope")
    require(await act("(lang) => backupFixture.prepare(lang, false)", lang), "Target setup")
    await control("toggle").click()
    def upload(name, payload):
        return {"name": name + ".retebackup", "mimeType": "application/octet-stream", "buffer": payload}
    corrupt = upload("corrupt", blob[:-1] + bytes([blob[-1] ^ 1]))
    for name, selected, password, status in (("wrong", path, data["wrong"], failed),
            ("corrupt", corrupt, data["passphrase"], failed),
            ("oversize", upload("large", bytes(65537)), data["passphrase"], invalid)):
        await review(selected, password)
        await expect(control("status"), name).to_contain_text(status)
        await expect(control("preview")).to_have_count(0)
        await expect(control("passphrase")).to_have_value("")
        await expect(control("file")).to_have_value("")
        await no_writes()
    await control("passphrase").fill(data["passphrase"])
    await act("() => backupFixture.interruptDownload()")
    await expect(control("status")).to_contain_text(stale)
    for mode in ("locked", "mode", "remove", "relay", "renew", "queued", "stale", "toolbar-aba", "toolbar", "toolbar-event", "disabled"):
        await preview()
        actor = other if mode == "toolbar-event" else page
        await actor.evaluate("(mode) => backupFixture.invalidate(mode)", mode)
        if mode != "disabled": await expect(control("status")).to_contain_text(stale)
        await expect(control("confirm")).to_have_count(0)
        require(await act("(stale) => backupFixture.noWrites(stale)", mode == "toolbar"), "Unexpected restore")
    await act("() => backupFixture.rerenderDisabled()")
    await expect(panel).to_have_count(0)
    await no_writes()
    require(await act("(lang) => backupFixture.prepare(lang, false)", lang), "Re-enable setup")
    await expect(control("toggle")).to_have_attribute("aria-expanded", "false")
    for name in ("file", "passphrase", "preview", "status", "confirm"):
        await expect(control(name)).to_have_count(0)
    await control("toggle").click()
    await preview()
    await control("toggle").click()
    await control("toggle").click()
    await expect(panel.locator('[data-testid="backup-preview"], [data-testid="backup-status"]')).to_have_count(0)
    await control("file").set_input_files(path)
    await control("passphrase").fill(data["passphrase"])
    await control("toggle").click()
    await control("toggle").click()
    await expect(control("passphrase")).to_have_value("")
    await expect(control("file")).to_have_value("")
    await no_writes()
    await preview()
    await control("confirm").click()
    await expect(control("status")).to_contain_text(applied)
    await page.wait_for_function("() => backupFixture.applied()")
    require(await act("(width) => backupFixture.clean(width)", width), "Overflow or body leakage")
    require(not pending and not violations and len(downloads) == 1, "Unexpected browser activity")
    require(not any(kind == "error" or any(secret in msg for secret in data["forbidden"])
                    for kind, msg in console), "Console error or leakage")
async def run():
    from playwright.async_api import async_playwright, expect
    with TemporaryDirectory(prefix="rete-settings-backup-") as directory:
        root = Path(directory)
        env = {"PATH": os.environ.get("PATH", os.defpath), "HOME": directory, "TMPDIR": directory}
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", VITE_SERVER, str(root / "cache"),
            cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        try:
            port = int(await asyncio.wait_for(process.stdout.readline(), 20))
            require(0 < port < 65536, "Invalid loopback port")
            async with async_playwright() as playwright:
                for lang, width in (("en", 320), ("ko", 390)):
                    context = await playwright.chromium.launch_persistent_context(
                        str(root / lang), channel="chrome", headless=True, env=env, downloads_path=str(root),
                        service_workers="block", accept_downloads=True, locale=lang, timeout=WAIT,
                        viewport={"width": width, "height": 800},
                        args=["--disable-background-networking", "--disable-component-update", "--disable-sync",
                              "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                              "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"])
                    try:
                        await asyncio.wait_for(exercise(context, f"http://127.0.0.1:{port}", root, lang, width, expect), 60)
                    except Exception as error:
                        raise FixtureCheckError(type(error).__name__) from None
                    finally:
                        await context.close()
        finally:
            if process.returncode is None:
                with suppress(ProcessLookupError): process.kill()
            await process.wait()
if __name__ == "__main__":
    try: asyncio.run(run())
    except FixtureCheckError as error:
        sys.exit(f"FAIL: PRD-441 SettingsBackup browser checks ({error})")
    except KeyboardInterrupt:
        sys.exit("FAIL: PRD-441 SettingsBackup browser fixture interrupted")
    except Exception as error:
        sys.exit(f"FAIL: PRD-441 SettingsBackup browser setup/cleanup ({type(error).__name__})")
    print("PASS: PRD-441 SettingsBackup EN/KO browser fixture")
