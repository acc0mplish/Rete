import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

BASE = Path(__file__).resolve().parent
CLIENT_DIR = BASE.parents[2]
VIEWPORTS = (320, 1280)


def build_assets(work_dir):
    """Build the synthetic React page into the temporary work directory."""
    shutil.copyfile(BASE / "page.jsx", work_dir / "page.jsx")
    bundle_script = (BASE / "bundle.mjs").read_text(encoding="utf-8")
    env = {**os.environ, "WORK": str(work_dir)}
    subprocess.run(
        ["node", "--input-type=module"],
        input=bundle_script,
        text=True,
        cwd=CLIENT_DIR,
        env=env,
        check=True,
    )


def handle_request(route, work_dir):
    """Serve only the local synthetic page and its temporary build assets."""
    name = route.request.url.split("/")[-1]
    if name in ("app.css", "app.js"):
        route.fulfill(path=work_dir / name)
    elif not name:
        route.fulfill(
            content_type="text/html",
            body=(
                '<meta charset=utf-8>'
                '<meta name="viewport" content="width=device-width,initial-scale=1">'
                '<link rel=stylesheet href="/app.css">'
                '<div id=root></div>'
                '<script type=module src="/app.js"></script>'
            ),
        )
    else:
        route.fulfill(status=404, body="{}")


def search(get, query):
    get("scoped-search").fill(query)
    get("scoped-submit").click()


def run_viewport(browser, width, work_dir):
    page = browser.new_page(viewport={"width": width, "height": 960})
    page.set_default_timeout(3500)
    page.on("pageerror", lambda error: print(str(error)[:190]))
    page.route("**/*", lambda route: handle_request(route, work_dir))
    page.goto("https://rete.test/")

    get = page.get_by_test_id
    prev = get("workspace-page-prev")
    nxt = get("workspace-page-next")

    # Initial page, scope gating, counts, and responsive overflow.
    expect(get("scoped-row-pc50")).to_have_count(1)
    expect(get("scoped-open-pc1")).to_have_count(0)
    expect(get("workspace-report-counts")).to_be_visible()
    expect(prev).to_be_disabled()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth+1")

    # Forward paging uses the server cursor and disables the final page.
    nxt.click()
    expect(get("scoped-row-pc51")).to_have_count(1)
    expect(get("scoped-row-pc1")).to_have_count(0)
    assert page.evaluate("queries.at(-1).cursor") == "opaque-one"
    if nxt.count():
        expect(nxt).to_be_disabled()

    # Backward paging returns to the first page.
    prev.click()
    expect(get("scoped-row-pc1")).to_have_count(1)

    # Repeated cursor responses must stop paging instead of looping forever.
    page.evaluate("window.loop=true")
    nxt.click()
    expect(get("scoped-row-pc51")).to_have_count(1)
    if nxt.count():
        expect(nxt).to_be_disabled()

    # New searches reset the cursor and keep the suspended state visible.
    search(get, "paused")
    expect(get("scoped-row-pc1")).to_contain_text("paused")
    assert page.evaluate("queries.at(-1).cursor") is None

    # A delayed earlier search must not overwrite the latest search result.
    search(get, "slow")
    search(get, "current")
    page.wait_for_timeout(750)
    expect(get("scoped-row-pc1")).to_contain_text("current")

    # Out-of-scope responses surface an error and hide report counts.
    search(get, "denied")
    expect(get("scoped-status")).to_have_attribute("data-state", "error")
    expect(get("workspace-report-counts")).to_have_count(0)

    # Admin detail selection is gated by role and cleared when paging away.
    page.evaluate('draw("admin")')
    expect(get("scoped-open-pc1")).to_be_visible()
    get("scoped-open-pc1").click()
    expect(get("workspace-device-detail")).to_be_visible()
    nxt.click()
    expect(get("scoped-row-pc51")).to_be_visible()
    expect(get("workspace-device-detail")).to_have_count(0)

    # Application refresh from page 2 with a selected admin detail resets to
    # page 1, clears the stale detail, and keeps the admin unchanged.
    expect(get("scoped-open-pc51")).to_be_visible()
    get("scoped-open-pc51").click()
    expect(get("workspace-device-detail")).to_be_visible()
    get("workspace-refresh").click()
    expect(get("scoped-row-pc1")).to_have_count(1)
    expect(get("scoped-open-pc1")).to_be_visible()
    expect(get("scoped-row-pc51")).to_have_count(0)
    expect(get("workspace-device-detail")).to_have_count(0)
    expect(prev).to_be_disabled()

    print(
        width,
        "PASS paging, cursor loop, reset, delayed response, denied scope, "
        "roles, stale detail, refresh",
    )
    page.close()


def main():
    with tempfile.TemporaryDirectory() as tmp:
        work_dir = Path(tmp)
        build_assets(work_dir)
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(channel="chrome")
            try:
                for width in VIEWPORTS:
                    run_viewport(browser, width, work_dir)
            finally:
                browser.close()


if __name__ == "__main__":
    main()
