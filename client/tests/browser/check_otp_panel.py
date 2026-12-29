"""Check the OTP policy panel in isolated Chromium with synthetic locks only."""

import asyncio, os, sys
from pathlib import Path
from tempfile import TemporaryDirectory

CLIENT = Path(__file__).resolve().parents[2]
WAIT_MS = 5_000
ASSETS = {"/fixture.js", "/fixture.css"}
VITE_SERVER = """
import { build, createServer } from 'vite';
const common = { configFile: false, envDir: false, publicDir: false, logLevel: 'silent' };
const bundle = await build({ ...common, build: { write: false, minify: false,
  modulePreload: false, cssCodeSplit: false, rolldownOptions: {
  input: 'tests/browser/otp-panel.js',
  output: { entryFileNames: 'fixture.js', assetFileNames: 'fixture[extname]' } } } });
const files = new Map(bundle.output.map((i) => ['/' + i.fileName, i.type === 'chunk' ? i.code : i.source]));
if (!files.has('/fixture.js') || !files.has('/fixture.css')) throw new Error('Unexpected fixture bundle');
files.set('/', '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">' +
  '<link rel="stylesheet" href="/fixture.css"><main id="root"></main>' +
  '<script type="module" src="/fixture.js"></script>');
const server = await createServer({ ...common, appType: 'custom', cacheDir: process.argv[1],
  optimizeDeps: { noDiscovery: true },
  server: { host: '127.0.0.1', port: 0, strictPort: true, hmr: false, ws: false, watch: null },
  plugins: [{ name: 'otp-panel-fixture', configureServer(vite) {
    vite.middlewares.use((req, res) => {
      const host = '127.0.0.1:' + vite.httpServer.address().port;
      if (req.headers.host !== host || req.method !== 'GET' || req.headers.authorization ||
          req.headers.cookie || !files.has(req.url)) { res.writeHead(403).end(); return; }
      const type = { '/': 'text/html', '/fixture.js': 'text/javascript', '/fixture.css': 'text/css' }[req.url];
      res.writeHead(200, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), usb=()',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; " +
          "img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; " +
          "sandbox allow-scripts allow-same-origin" }).end(files.get(req.url));
    });
  } }],
});
await server.listen();
console.log(server.httpServer.address().port);
"""
INSPECT = """() => {
  const panel = document.querySelector('[data-testid="otp-policy-status"]');
  if (!panel) return null;
  const box = (el) => { const r = el.getBoundingClientRect(); return { w: r.width, h: r.height, top: r.top, bottom: r.bottom, left: r.left, right: r.right }; };
  const buttons = [...panel.querySelectorAll("button")].map((b) => ({ id: b.dataset.testid || "",
    text: b.textContent.trim(), disabled: b.disabled, aria: b.getAttribute("aria-disabled"), ...box(b) }));
  const boxes = [panel, panel.parentElement, panel.closest(".settings-body"), document.documentElement, document.body]
    .filter(Boolean).map((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
  return { width: innerWidth, height: innerHeight, title: panel.querySelector(".row-title")?.textContent || "",
    text: panel.textContent || "", buttons, boxes, fields: document.querySelectorAll("input,textarea,select,[contenteditable]").length,
    forms: document.querySelectorAll("form").length, storage: [localStorage.length, sessionStorage.length],
    overflow: document.documentElement.scrollWidth > innerWidth || document.body.scrollWidth > innerWidth };
}"""
LABELS = {
    "ko": {"title": "로컬 OTP 정책", "otp-panel-register": "등록", "otp-panel-display": "코드 표시", "otp-panel-lock": "다시 인증"},
    "en": {"title": "Local OTP policy", "otp-panel-register": "Register", "otp-panel-display": "Show code", "otp-panel-lock": "Verify again"},
}
POLICY = {("ko", "allow"): "조직 정책에서 등록을 허용합니다.", ("en", "allow"): "Organization policy allows registration.",
          ("ko", "deny"): "조직 정책에서 등록을 금지합니다.", ("en", "deny"): "Organization policy prohibits registration."}

async def stop(process):
    if process.returncode is None:
        process.terminate()
        try: await asyncio.wait_for(process.wait(), 3)
        except TimeoutError:
            process.kill()
            await process.wait()

async def check_view(page, width, lang, policy, open_):
    data = await page.evaluate(INSPECT)
    if not isinstance(data, dict): raise RuntimeError("Missing OTP policy panel")
    want = ({"otp-panel-register", "otp-panel-display"} if policy == "allow"
            else {"otp-panel-display"}) if open_ else {"otp-panel-lock"}
    buttons, labels = data["buttons"], LABELS[lang]
    if len(buttons) != len(want) or {b["id"] for b in buttons} != want: raise RuntimeError("Unexpected OTP panel actions")
    if data["title"] != labels["title"] or POLICY[(lang, policy)] not in data["text"]: raise RuntimeError("Unexpected OTP panel copy")
    for b in buttons:
        if (b["text"] != labels[b["id"]] or b["w"] <= 0 or b["h"] <= 0 or b["left"] < 0
                or b["right"] > width or b["top"] < 0 or b["bottom"] > data["height"]
                or b["disabled"] != (not open_) or b["aria"] == "true"): raise RuntimeError("Unexpected OTP panel button layout")
    if (data["width"] != width or data["overflow"] or data["fields"] or data["forms"]
            or data["storage"] != [0, 0] or any(b["scroll"] > b["client"] + 1 for b in data["boxes"])):
        raise RuntimeError("Unexpected OTP panel layout or input")
async def expect_call(page, register, korean):
    await page.wait_for_function("() => window.otpPanelFixture.calls().length >= 1")
    await page.wait_for_function("""() => document.querySelector('[data-testid="otp-panel-display"]:enabled')
        && !document.querySelector('[data-testid="otp-policy-status"] [role="status"]').textContent.trim()""")
    calls = await page.evaluate("() => window.otpPanelFixture.calls()")
    action = {"cmd": "openOtpPanel", "register": register, "korean": korean}
    if calls != [{"cmd": "app_action", "args": {"action": action}}]: raise RuntimeError("Unexpected OTP panel invoke payload")

async def tab_to(page, testid):
    await page.keyboard.press("Tab")
    active = await page.evaluate("""() => document.activeElement === document.body
        ? null : document.activeElement?.dataset?.testid || "(unidentified element)" """)
    if active != testid:
        raise RuntimeError(f"Unexpected OTP panel tab order: expected {testid}, got {active}")

async def prepare(page, lang, policy, open_):
    if await page.evaluate("(a) => window.otpPanelFixture.prepare(...a)", [lang, policy, open_]) is not True:
        raise RuntimeError("OTP fixture did not prepare")

async def verify_cases(page):
    for lang, korean in (("ko", True), ("en", False)):
        for width in (320, 390):
            await page.set_viewport_size({"width": width, "height": 800})
            await prepare(page, lang, "allow", True)
            await check_view(page, width, lang, "allow", True)
            await tab_to(page, "otp-panel-register")
            await tab_to(page, "otp-panel-display")
            await page.keyboard.press("Space")
            await expect_call(page, False, korean)
            await prepare(page, lang, "allow", True)
            await tab_to(page, "otp-panel-register")
            await page.keyboard.press("Enter")
            await expect_call(page, True, korean)
            await prepare(page, lang, "deny", True)
            await check_view(page, width, lang, "deny", True)
            await tab_to(page, "otp-panel-display")
            await page.keyboard.press("Enter")
            await expect_call(page, False, korean)
            for policy in ("allow", "deny"):
                await prepare(page, lang, policy, False)
                await check_view(page, width, lang, policy, False)
                await tab_to(page, None)
                await page.keyboard.press("Enter")
                if await page.evaluate("() => window.otpPanelFixture.calls()") != []:
                    raise RuntimeError("Locked OTP panel invoked an action")
            for mode in ("expire", "hide"):
                await prepare(page, lang, "allow", True)
                if await page.evaluate("(m) => window.otpPanelFixture.lock(m)", mode) is not True:
                    raise RuntimeError("OTP fixture did not lock")
                await check_view(page, width, lang, "allow", False)
                if await page.evaluate("() => window.otpPanelFixture.calls()") != []:
                    raise RuntimeError("Locked OTP panel invoked an action")

async def exercise(context, origin):
    pending = {origin + "/", *(origin + path for path in ASSETS)}
    violations, page_errors = [], []

    async def restrict(route):
        if route.request.method == "GET" and route.request.url in pending:
            pending.remove(route.request.url)
            await route.continue_()
            return
        violations.append(True)
        await route.abort()

    async def reject_socket(route):
        violations.append(True)
        await route.close(code=1008)

    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(WAIT_MS)
    page = await context.new_page()
    page.on("pageerror", lambda _error: page_errors.append(True))
    await page.goto(origin + "/", timeout=WAIT_MS)
    await page.wait_for_function("() => !!window.otpPanelFixture")
    await verify_cases(page)
    if pending or violations or page_errors or page.url != origin + "/" or await context.cookies():
        raise RuntimeError("Unexpected browser activity")

async def run():
    from playwright.async_api import async_playwright
    with TemporaryDirectory(prefix="rete-otp-panel-") as directory:
        root = Path(directory)
        env = {"PATH": os.environ.get("PATH", os.defpath), "HOME": directory, "USERPROFILE": directory, "TMPDIR": directory}
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", VITE_SERVER, str(root / "cache"),
            cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        try:
            port = int(await asyncio.wait_for(process.stdout.readline(), 20))
            if not 0 < port < 65536: raise RuntimeError("Invalid local port")
            async with async_playwright() as playwright:
                context = await playwright.chromium.launch_persistent_context(
                    str(root / "chrome"), channel="chrome", headless=True, env=env,
                    service_workers="block", viewport={"width": 320, "height": 800},
                    timeout=WAIT_MS, args=["--disable-background-networking",
                        "--disable-component-update", "--disable-sync", "--no-proxy-server",
                        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"])
                try:
                    return await asyncio.wait_for(exercise(context, f"http://127.0.0.1:{port}"), 60)
                finally:
                    await asyncio.wait_for(context.close(), 5)
        finally:
            await stop(process)

def main():
    try: asyncio.run(run())
    except (Exception, KeyboardInterrupt):
        print("FAIL: OTP panel browser fixture", file=sys.stderr)
        return 1
    print("PASS: OTP panel layout, keyboard, actions, and lock states")
    return 0

if __name__ == "__main__":
    sys.exit(main())
