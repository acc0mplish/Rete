"""Acceptance checks for personal console module overrides and settings support.

Suggested data-testids for the rendered surfaces exercised here:
- console-personal-modules, console-personal-modules-save
- console-account-role
- console-setting-relay-override, console-setting-sync-manual,
  console-setting-native-app-lock, console-setting-unavailable-reason
- console-idle-signout, console-browser-idle-logout

The checks accept both the English and Korean console localizations and never
mock console responses.
"""

import json
import re
import time

from check import require

CONSOLE = "/api/management/console"
CONTROL_SELECTOR = (
    "button, input, select, textarea, [role='switch'], [role='checkbox'], "
    "[role='radio'], [role='combobox'], [role='slider'], [role='spinbutton']"
)
FEATURE_LABEL_SELECTOR = (
    "dt, label, legend, .rc-ap-field__label, h2, h3, h4, h5, strong, p, span"
)
UNAVAILABLE_RE = re.compile(
    r"(unavailable|not\s+available|unsupported|not\s+supported|cannot|can't|"
    r"unable|disabled\s+(?:in|on|for|here)|not\s+enabled|"
    r"사용할\s+수\s+없|사용\s*불가|지원하지\s+않|지원되지\s+않|비활성|"
    r"변경할\s*수\s*없|사용하지\s+못|잠겨\s+있|불가능)",
    re.I,
)
REASON_RE = re.compile(
    r"(because|reason\s*[:：\-]|requires?|needs?|only\b|managed\s+by|provided\s+by|"
    r"configured\s+by|blocked\s+by|not\s+(?:yet\s+)?(?:supported|available|exposed|"
    r"implemented|configured)\s+(?:by|in|on|for|from)|desktop|browser|host|server|"
    r"administrator|admin|endpoint|api|"
    r"때문|사유|이유|필요|에서만|관리|제공|차단|서버|관리자|데스크톱|호스트|브라우저)",
    re.I,
)
FEATURES = (
    {
        "key": "relay address override",
        "label": re.compile(
            r"(relay\s+(?:server\s+)?(?:address|url|endpoint|override|server)|"
            r"custom\s+relay|override\s+(?:the\s+)?relay|"
            r"릴레이\s*(?:서버\s*)?(?:주소|재정의|덮어쓰기|설정|URL))",
            re.I,
        ),
        "testids": (
            "console-setting-relay-override",
            "console-relay-override",
            "console-relay-address",
            "console-setting-relay-address",
            "settings-relay-address",
        ),
    },
    {
        "key": "manual sync configuration",
        "label": re.compile(
            r"(manual(?:ly)?\s+(?:sync|synchroni[sz]ation)"
            r"(?:\s+(?:config(?:uration)?|settings?|mode))?|"
            r"(?:sync|synchroni[sz]ation)\s+(?:config(?:uration)?|settings?|mode|manual|interval)|"
            r"수동\s*(?:동기화|싱크)(?:\s*(?:설정|구성))?|"
            r"(?:동기화|싱크)\s*(?:설정|구성|수동|간격))",
            re.I,
        ),
        "testids": (
            "console-setting-sync-manual",
            "console-manual-sync",
            "console-sync-manual",
            "console-sync-config",
            "console-setting-sync-config",
            "settings-sync-interval",
        ),
    },
    {
        "key": "native app lock",
        "label": re.compile(
            r"(native\s+(?:app(?:lication)?\s+)?lock(?:\s*screen)?|"
            r"app(?:lication)?\s+lock|네이티브\s*앱\s*잠금|앱\s*잠금|네이티브\s*잠금)",
            re.I,
        ),
        "testids": (
            "console-setting-native-app-lock",
            "console-native-app-lock",
            "console-native-lock",
            "console-app-lock",
            "console-setting-app-lock",
            "settings-app-lock",
        ),
    },
)

_VISIBLE_TEXT_JS = """
el => {
  const isHidden = (node) => {
    for (let cur = node; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (cur.getAttribute && cur.getAttribute('aria-hidden') === 'true') return true;
      const style = window.getComputedStyle(cur);
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return true;
      if (cur === el) break;
    }
    return false;
  };
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const out = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const text = (node.nodeValue || '').trim();
    if (!text) continue;
    const parent = node.parentElement;
    if (!parent) continue;
    if (isHidden(parent)) continue;
    out.push(text);
  }
  return out.join(' ');
}
"""

_ARIA_REFS_JS = """
el => {
  const out = [];
  const nodes = [el, ...el.querySelectorAll(
    '[aria-describedby], [aria-labelledby], [aria-label], [aria-description], [title]'
  )];
  for (const node of nodes) {
    for (const attr of ['aria-label', 'aria-description', 'title']) {
      const value = node.getAttribute(attr);
      if (value && value.trim()) out.push({ kind: 'attr', value: value.trim() });
    }
    for (const attr of ['aria-describedby', 'aria-labelledby']) {
      const value = node.getAttribute(attr);
      if (!value) continue;
      for (const id of value.split(/\\s+/)) {
        if (id) out.push({ kind: 'id', value: id });
      }
    }
  }
  return out;
}
"""


def _wait_until(page, predicate, timeout=5.0, step_ms=100):
    deadline = time.time() + timeout
    while True:
        try:
            if predicate():
                return True
        except Exception:
            pass
        if time.time() >= deadline:
            return False
        page.wait_for_timeout(step_ms)


def _is_visible(locator):
    try:
        return locator.count() > 0 and locator.first.is_visible()
    except Exception:
        return False


def _is_disabled(locator):
    try:
        if locator.is_disabled():
            return True
    except Exception:
        pass
    try:
        if locator.get_attribute("disabled") is not None:
            return True
        if (locator.get_attribute("aria-disabled") or "").strip().lower() == "true":
            return True
    except Exception:
        pass
    try:
        return bool(locator.evaluate(
            "el => el.disabled === true || !!el.closest('fieldset[disabled]') || "
            "(typeof el.matches === 'function' && el.matches(':disabled'))"
        ))
    except Exception:
        return False


def _action_predicate(origin, action):
    url = origin + CONSOLE

    def predicate(response):
        request = response.request
        if request.method != "POST" or response.url != url:
            return False
        try:
            body = json.loads(request.post_data or "{}")
        except ValueError:
            return False
        return isinstance(body, dict) and body.get("action") == action

    return predicate


def _wait_settings_ready(page, expect):
    expect(page.locator(".rete-portal")).to_be_visible()
    expect(page.locator('[data-testid="console-settings"]')).to_be_visible()
    expect(page.locator('[data-testid="console-forbidden"]')).to_have_count(0)
    expect(page.locator('[data-testid="console-expired"]')).to_have_count(0)
    expect(page.locator('[data-testid="console-appearance"]')).to_be_visible()
    expect(page.locator('[data-testid="console-appearance-loading"]')).to_have_count(
        0, timeout=15000,
    )


def _open_settings(page, origin, expect):
    page.goto(origin + "/#/console/settings")
    _wait_settings_ready(page, expect)


def _account_facts(page):
    heading = page.locator("#rc-settings-account")
    if heading.count() == 0:
        return None
    card = heading.first.locator("xpath=ancestor::section[1]")
    if card.count() == 0:
        return None
    facts = {}
    rows = card.locator("dl.rc-facts > div")
    for index in range(rows.count()):
        item = rows.nth(index)
        dt = item.locator("dt")
        dd = item.locator("dd")
        if dt.count() == 0 or dd.count() == 0:
            continue
        key = (dt.first.inner_text() or "").strip()
        value = (dd.first.inner_text() or "").strip()
        facts.setdefault(key, []).append(value)
    return card.first, facts


def _assert_ordinary_viewer(page):
    parsed = _account_facts(page)
    require(parsed is not None, "Account details card is not rendered on the settings route")
    _, facts = parsed
    roles = [
        value
        for key, values in facts.items()
        if re.fullmatch(r"(role|역할)", key.strip(), re.I)
        for value in values
    ]
    require(len(roles) > 0, "Account details do not expose the signed-in role")
    role = roles[0]
    require(
        "viewer" in role.lower() or "뷰어" in role,
        f"expected an ordinary viewer account, found role {role!r}",
    )
    require(
        "admin" not in role.lower() and "employee" not in role.lower(),
        f"viewer check must not use an admin or employee account, found role {role!r}",
    )
    duties = [
        value
        for key, values in facts.items()
        if re.fullmatch(r"(duty|업무)", key.strip(), re.I)
        for value in values
    ]
    for duty in duties:
        require(
            re.search(r"employee|admin|직원|관리자", duty, re.I) is None,
            f"viewer check must use an ordinary viewer, found duty {duty!r}",
        )
    restricted = [
        key for key in facts
        if re.fullmatch(r"(grants|expiry|revocation|권한 부여|만료|권한 해제)", key.strip(), re.I)
    ]
    require(
        len(restricted) == 0,
        f"viewer account has restricted employee/delegate duty fields: {sorted(restricted)!r}",
    )


def _visible_cat_rows(page):
    rows = page.locator(".rc-cat-row")
    visible = 0
    for index in range(rows.count()):
        try:
            if rows.nth(index).is_visible():
                visible += 1
        except Exception:
            continue
    return visible


def _ensure_personal_modules_visible(page, expect):
    scope = page.locator('[data-testid="console-settings"]')
    expect(scope).to_be_visible()
    if _wait_until(page, lambda: _visible_cat_rows(page) > 0, timeout=1.0):
        return True
    if scope.locator(".rc-cat").count() > 0:
        if _wait_until(page, lambda: _visible_cat_rows(page) > 0, timeout=10.0):
            return True
    triggers = scope.locator('[role="tab"], summary, button, a')
    total = triggers.count()
    for index in range(total):
        trigger = triggers.nth(index)
        try:
            if not trigger.is_visible():
                continue
            text = (trigger.inner_text() or "").strip()
            if re.search(r"module|모듈", text, re.I) is None:
                continue
            if re.search(r"reset\s+policy|정책\s*초기화|Rete\s+modules|Rete\s+모듈\s*관리", text, re.I):
                continue
            href = trigger.get_attribute("href") or ""
            if href and re.search(r"/console/modules\b", href):
                continue
            if _is_disabled(trigger):
                continue
            trigger.click()
            if _wait_until(page, lambda: _visible_cat_rows(page) > 0, timeout=4.0):
                return True
        except Exception:
            continue
    return _visible_cat_rows(page) > 0


def _row_by_id(page, module_id):
    exact = re.compile(rf"^{re.escape(module_id)}$")
    return page.locator(".rc-cat-row").filter(
        has=page.locator("code.rc-cat-id", has_text=exact)
    )


def _wait_for_module_row(page, module_id, timeout_ms=10000):
    try:
        _row_by_id(page, module_id).first.wait_for(state="visible", timeout=timeout_ms)
        return True
    except Exception:
        return False


def _row_is_optional(row):
    group = row.locator("xpath=ancestor::section[contains(@class,'rc-cat-group')][1]")
    if group.count() == 0:
        return True
    title = group.locator(".rc-cat-group-title")
    if title.count() == 0:
        return True
    text = (title.first.inner_text() or "").strip()
    return re.search(r"optional|선택", text, re.I) is not None


def _control_visible(control):
    try:
        if control.is_visible():
            return True
    except Exception:
        pass
    try:
        label = control.locator("xpath=ancestor::label[1]")
        return label.count() > 0 and label.first.is_visible()
    except Exception:
        return False


def _pick_personal_module(page):
    rows = page.locator(".rc-cat-row")
    total = rows.count()
    require(total > 0, "no personal module rows are rendered for the viewer")
    preferred = None
    fallback = None
    for index in range(total):
        row = rows.nth(index)
        try:
            if not row.is_visible():
                continue
            id_loc = row.locator("code.rc-cat-id")
            if id_loc.count() == 0:
                continue
            module_id = (id_loc.first.inner_text() or "").strip()
            if not module_id or not _row_is_optional(row):
                continue
            personal = row.locator(".rc-cat-control.is-personal")
            if personal.count() == 0:
                continue
            switches = personal.first.locator('[role="switch"]')
            if switches.count() == 0:
                continue
            switch = switches.first
            if _is_disabled(switch) or not _control_visible(switch):
                continue
            buttons = personal.first.locator("button")
            reset_visible = any(buttons.nth(i).is_visible() for i in range(buttons.count()))
            inherited = not reset_visible
            if inherited and preferred is None:
                preferred = (module_id, True)
            if fallback is None:
                fallback = (module_id, inherited)
        except Exception:
            continue
    require(
        preferred is not None or fallback is not None,
        "no optional module exposes an enabled personal override control for the viewer",
    )
    return preferred if preferred is not None else fallback


def _personal_parts(page, module_id):
    rows = _row_by_id(page, module_id)
    require(rows.count() > 0, f"module row {module_id} is not rendered")
    row = rows.first
    require(row.is_visible(), f"module row {module_id} is not visible")
    personal = row.locator(".rc-cat-control.is-personal")
    require(personal.count() > 0, f"module row {module_id} has no personal override control")
    switches = personal.first.locator('[role="switch"]')
    require(switches.count() > 0, f"module row {module_id} personal override is missing a switch")
    reset = None
    buttons = personal.first.locator("button")
    for index in range(buttons.count()):
        if buttons.nth(index).is_visible():
            reset = buttons.nth(index)
            break
    return row, personal.first, switches.first, reset


def _personal_switch_state(page, module_id):
    rows = _row_by_id(page, module_id)
    if rows.count() == 0:
        return None
    switches = rows.first.locator(".rc-cat-control.is-personal [role='switch']")
    if switches.count() == 0:
        return None
    try:
        return switches.first.is_checked()
    except Exception:
        return None


def _has_personal_reset(page, module_id):
    rows = _row_by_id(page, module_id)
    if rows.count() == 0:
        return False
    buttons = rows.first.locator(".rc-cat-control.is-personal button")
    for index in range(buttons.count()):
        try:
            if buttons.nth(index).is_visible():
                return True
        except Exception:
            continue
    return False


def _personal_is_inherited(page, module_id):
    return _personal_switch_state(page, module_id) is False and not _has_personal_reset(page, module_id)


def _admin_toggle_state(page, module_id):
    rows = _row_by_id(page, module_id)
    if rows.count() == 0:
        return None
    row = rows.first
    state = {}
    for key, selector in (
        ("enabled", ".rc-cat-control.is-enable [role='switch']"),
        ("enforced", ".rc-cat-control.is-enforce [role='switch']"),
    ):
        switches = row.locator(selector)
        if switches.count() == 0:
            state[key] = None
        else:
            try:
                state[key] = switches.first.is_checked()
            except Exception:
                state[key] = None
    return state


def _effective_state(page, module_id):
    rows = _row_by_id(page, module_id)
    if rows.count() == 0:
        return None
    badge = rows.first.locator(".rc-cat-eff")
    if badge.count() == 0:
        return None
    return " ".join((badge.first.get_attribute("class") or "").split())


def _visible_dialog(page):
    dialogs = page.locator('[role="dialog"]')
    for index in range(dialogs.count()):
        dialog = dialogs.nth(index)
        try:
            if dialog.is_visible():
                return dialog
        except Exception:
            continue
    return None


def _dialog_confirm_button(dialog):
    buttons = dialog.locator("button")
    total = buttons.count()
    require(total > 0, "confirmation dialog has no actions")
    for index in reversed(range(total)):
        button = buttons.nth(index)
        if not button.is_visible():
            continue
        text = (button.inner_text() or "").strip()
        if re.fullmatch(r"(cancel|취소)", text, re.I):
            continue
        return button
    return buttons.last


def _personal_save_button(page):
    for testid in (
        "console-personal-modules-save",
        "console-personal-save",
        "console-module-personal-save",
    ):
        locator = page.locator(f'[data-testid="{testid}"]')
        if _is_visible(locator):
            return locator.first
    rows = page.locator(".rc-cat-rows")
    if rows.count() == 0:
        return None
    section = rows.first.locator("xpath=ancestor::section[1]")
    if section.count() == 0:
        return None
    buttons = section.first.locator("button")
    for index in range(buttons.count()):
        button = buttons.nth(index)
        try:
            if not button.is_visible():
                continue
            if button.get_attribute("data-testid") == "console-appearance-save":
                continue
            label = (
                (button.inner_text() or "") + " " + (button.get_attribute("aria-label") or "")
            ).strip()
            if re.search(r"save\s*(?:changes?|personal|module)|개인.*저장|(?:^|\s)저장(?:\s|$)", label, re.I):
                return button
        except Exception:
            continue
    return None


def _click_trigger(trigger):
    try:
        is_switch = (trigger.get_attribute("role") or "").strip().lower() == "switch"
    except Exception:
        is_switch = False
    if is_switch:
        label = trigger.locator("xpath=ancestor::label[1]")
        if label.count() > 0 and label.first.is_visible():
            label.first.click()
            return
    trigger.click()


def _activate_personal_change(page, origin, module_id, trigger, seen):
    before = len(seen)
    _click_trigger(trigger)
    dialog = None
    deadline = time.time() + 3.0
    while time.time() < deadline:
        candidate = _visible_dialog(page)
        if candidate is not None:
            dialog = candidate
            break
        if len(seen) > before:
            break
        page.wait_for_timeout(100)
    if dialog is not None:
        require(
            re.search(r"personal|개인", dialog.inner_text() or "", re.I) is not None,
            "module confirmation dialog does not describe a personal-rule change",
        )
        confirm = _dialog_confirm_button(dialog)
        with page.expect_response(_action_predicate(origin, "modules.change")) as info:
            confirm.click()
        response = info.value
        require(
            200 <= response.status < 300,
            f"modules.change failed with status {response.status}",
        )
        require(
            _wait_until(page, lambda: _visible_dialog(page) is None),
            "module confirmation dialog did not close after saving",
        )
        return
    new_changes = [
        body for body in seen[before:]
        if isinstance(body, dict) and body.get("action") == "modules.change"
    ]
    if new_changes:
        require(
            isinstance(new_changes[-1].get("payload"), dict)
            and new_changes[-1]["payload"].get("kind") == "personal",
            "personal module change sent a non-personal policy change",
        )
        return
    save = _personal_save_button(page)
    if save is not None and not _is_disabled(save):
        with page.expect_response(_action_predicate(origin, "modules.change")) as info:
            save.click()
        response = info.value
        require(
            200 <= response.status < 300,
            f"modules.change failed with status {response.status}",
        )
        return
    require(False, "changing the personal module override did not request a modules.change save")


def _is_scope_grant(body):
    action = str(body.get("action") or "")
    if not action:
        return False
    if re.search(r"grant", action, re.I):
        return True
    return bool(
        re.search(r"scope", action, re.I)
        and re.search(r"(change|save|update|set|assign|add|remove|delete|revoke)", action, re.I)
    )


def _assert_personal_requests(seen, module_id):
    bodies = [body for body in seen if isinstance(body, dict)]
    changes = [body for body in bodies if body.get("action") == "modules.change"]
    payloads = [body.get("payload") for body in changes if isinstance(body.get("payload"), dict)]
    require(
        any(p.get("kind") == "personal" and p.get("id") == module_id for p in payloads),
        "viewer personal module change did not call modules.change with kind personal",
    )
    require(
        all(p.get("kind") == "personal" and p.get("id") == module_id for p in payloads),
        f"viewer module changes must stay personal and scoped to {module_id}: {payloads!r}",
    )
    require(
        any(p.get("value") in (True, False) for p in payloads),
        "no saved personal override value was requested for the module",
    )
    require(
        any(p.get("value") is None for p in payloads),
        "reset to inherited organization policy was not saved with a null personal value",
    )
    require(
        not any(body.get("action") == "modules.reset" for body in bodies),
        "viewer must not trigger an organization-wide module policy reset",
    )
    scope_grants = [body for body in bodies if _is_scope_grant(body)]
    require(
        len(scope_grants) == 0,
        "viewer personal module changes must not require organizational scope grants: "
        + repr([body.get("action") for body in scope_grants]),
    )


def check_personal_modules(page, origin, expect):
    """Viewer changes and resets an own optional module without admin policy edits.

    Precondition: the page has completed the real sign-in flow as an ordinary
    viewer (not an employee or administrator). The check verifies the Account
    card on the settings route and keeps the direct admin catalogue route denied.
    """
    page.set_viewport_size({"width": 1280, "height": 720})
    console_url = origin + CONSOLE
    seen = []

    def handler(route):
        request = route.request
        if request.method == "POST" and request.url == console_url:
            try:
                body = json.loads(request.post_data or "{}")
            except ValueError:
                body = {}
            if isinstance(body, dict):
                seen.append(body)
        route.continue_()

    page.route(console_url, handler)
    try:
        _open_settings(page, origin, expect)
        _assert_ordinary_viewer(page)
        require(
            _ensure_personal_modules_visible(page, expect),
            "settings route does not render the viewer's personal module controls",
        )
        module_id, initial_inherited = _pick_personal_module(page)
        admin_before = _admin_toggle_state(page, module_id)
        effective_before = _effective_state(page, module_id)
        _, _, switch, _ = _personal_parts(page, module_id)
        before_checked = bool(switch.is_checked())

        _activate_personal_change(page, origin, module_id, switch, seen)
        expected_checked = not before_checked
        require(
            _wait_until(page, lambda: _personal_switch_state(page, module_id) == expected_checked),
            "personal override switch did not reflect the saved personal value",
        )
        require(
            _wait_until(page, lambda: _has_personal_reset(page, module_id)),
            "saved personal override does not expose a reset-to-inheritance control",
        )

        page.reload()
        _wait_settings_ready(page, expect)
        require(
            _ensure_personal_modules_visible(page, expect),
            "personal module controls did not render after reload",
        )
        require(
            _wait_for_module_row(page, module_id),
            f"module row {module_id} did not reload from the server",
        )
        require(
            _personal_switch_state(page, module_id) == expected_checked,
            "saved personal override did not persist across reload",
        )
        require(
            _has_personal_reset(page, module_id),
            "reset-to-inheritance control is missing after reload",
        )
        require(
            _admin_toggle_state(page, module_id) == admin_before,
            "changing a personal module altered organization enable/enforce toggles",
        )

        _, _, _, reset = _personal_parts(page, module_id)
        require(reset is not None and reset.is_visible(), "reset-to-inheritance control is not visible")
        label = ((reset.inner_text() or "") + " " + (reset.get_attribute("aria-label") or "")).strip()
        require(
            re.search(r"reset|inherit|초기화|상속", label, re.I) is not None,
            f"reset control is not labelled as resetting to inheritance: {label!r}",
        )
        _activate_personal_change(page, origin, module_id, reset, seen)
        require(
            _wait_until(page, lambda: _personal_is_inherited(page, module_id)),
            "personal override did not reset to inherited organization policy",
        )

        page.reload()
        _wait_settings_ready(page, expect)
        require(
            _ensure_personal_modules_visible(page, expect),
            "personal module controls did not render after reset reload",
        )
        require(
            _wait_for_module_row(page, module_id),
            f"module row {module_id} did not reload after reset",
        )
        require(
            _personal_is_inherited(page, module_id),
            "reset to inherited organization policy did not persist across reload",
        )
        require(
            _admin_toggle_state(page, module_id) == admin_before,
            "reset to inheritance altered organization enable/enforce toggles",
        )
        if initial_inherited:
            require(
                _effective_state(page, module_id) == effective_before,
                "resetting to inheritance did not restore the original organization-effective state",
            )
        _assert_personal_requests(seen, module_id)

        before_denied = len(seen)
        page.goto(origin + "/#/console/modules")
        expect(page.locator(".rete-portal")).to_be_visible()
        forbidden = page.locator('[data-testid="console-forbidden"]')
        expect(forbidden).to_be_visible()
        require(
            page.locator(".rc-cat-row").count() == 0,
            "admin module catalogue rows must not render for a viewer on the direct admin route",
        )
        require(
            page.locator(".rc-cat-control").count() == 0,
            "module policy controls must not render for a viewer on the direct admin route",
        )
        denied_text = forbidden.inner_text() or ""
        language = (page.locator("html").get_attribute("lang") or "").strip().lower()
        if language.startswith("ko"):
            require(
                "접근 권한이 없습니다" in denied_text,
                f"admin catalogue denial is not localized in Korean: {denied_text!r}",
            )
        elif language.startswith("en"):
            require(
                "Access denied" in denied_text,
                f"admin catalogue denial is not localized in English: {denied_text!r}",
            )
        else:
            require(
                "Access denied" in denied_text or "접근 권한이 없습니다" in denied_text,
                f"admin catalogue denial is not shown in a supported locale: {denied_text!r}",
            )
        denied_requests = seen[before_denied:]
        require(
            not any(
                isinstance(body, dict)
                and body.get("action") in ("modules.change", "modules.reset")
                for body in denied_requests
            ),
            "admin module catalogue mutated module policy for a viewer",
        )
    finally:
        try:
            page.unroute(console_url, handler)
        except Exception:
            pass


def _tab_panel(page, tab):
    panel_id = tab.get_attribute("aria-controls")
    if panel_id:
        return page.locator(f'[id="{panel_id}"]')
    return page.locator('[role="tabpanel"]')


def _appearance_tabs(page, expect):
    security_tabs = page.locator('[role="tab"]').filter(
        has_text=re.compile(r"connection|security|연결|보안", re.I)
    )
    expect(security_tabs.first).to_be_visible()
    tablist = security_tabs.first.locator("xpath=ancestor::*[@role='tablist'][1]")
    require(tablist.count() > 0, "Connection · Security tab is not inside an appearance tablist")
    return tablist.first.locator('[role="tab"]')


def _open_security_tab(page, expect):
    tabs = _appearance_tabs(page, expect)
    total = tabs.count()
    for index in range(total):
        tab = tabs.nth(index)
        text = (tab.inner_text() or "").strip()
        if re.search(r"connection|security|연결|보안", text, re.I) is None:
            continue
        expect(tab).to_be_visible()
        tab.click()
        panel = _tab_panel(page, tab)
        expect(panel.first).to_be_visible()
        return panel.first
    require(False, "settings is missing the Connection · Security tab")


def _feature_container(page, scope, spec):
    for testid in spec["testids"]:
        locator = scope.locator(f'[data-testid="{testid}"]')
        if locator.count() == 0:
            locator = page.locator(f'[data-testid="{testid}"]')
        if _is_visible(locator):
            return locator.first
    labels = scope.locator(FEATURE_LABEL_SELECTOR).filter(has_text=spec["label"])
    candidates = []
    total = labels.count()
    for index in range(total):
        element = labels.nth(index)
        try:
            if not element.is_visible():
                continue
            text = (element.inner_text() or "").strip()
            if not text or len(text) > 160:
                continue
            if spec["label"].search(text) is None:
                continue
            candidates.append((len(text), element))
        except Exception:
            continue
    candidates.sort(key=lambda pair: pair[0])
    for _, element in candidates:
        container = element.locator(
            "xpath=ancestor::*[(self::div or self::section or self::fieldset or "
            "self::li or self::tr) and (.//button or .//input or .//select or "
            ".//textarea or .//*[@role='switch'] or .//*[@role='checkbox'] or "
            ".//*[@role='radio'] or .//*[@role='combobox'])][1]"
        )
        if container.count() == 0:
            continue
        candidate = container.first
        try:
            if not candidate.is_visible():
                continue
            if (candidate.get_attribute("role") or "").strip() == "tabpanel":
                continue
            return candidate
        except Exception:
            continue
    return None


def _accessible_visible_text(page, container):
    try:
        parts = []
        visible = container.evaluate(_VISIBLE_TEXT_JS)
        if isinstance(visible, str) and visible.strip():
            parts.append(visible.strip())
        refs = container.evaluate(_ARIA_REFS_JS) or []
        seen_ids = set()
        for ref in refs:
            if not isinstance(ref, dict):
                continue
            if ref.get("kind") != "id":
                continue
            ref_id = str(ref.get("value") or "").strip()
            if not ref_id or ref_id in seen_ids:
                continue
            seen_ids.add(ref_id)
            safe = ref_id.replace("\\", "\\\\").replace('"', '\\"')
            target = page.locator(f'[id="{safe}"]')
            if target.count() == 0:
                return "", f"ARIA reference target #{ref_id} is missing"
            first = target.first
            if not first.is_visible():
                return "", f"ARIA reference target #{ref_id} is not visible"
            hidden = first.evaluate(
                """el => el.getAttribute('aria-hidden') === 'true' || """
                """el.closest('[aria-hidden="true"]') !== null"""
            )
            if hidden:
                return "", f"ARIA reference target #{ref_id} is aria-hidden"
            text = (first.inner_text() or "").strip()
            if text:
                parts.append(text)
        return " ".join(parts), None
    except Exception as exc:
        return "", f"could not inspect accessible text: {exc}"


def _assert_unavailable_feature(page, expect, container, spec):
    key = spec["key"]
    expect(container).to_be_visible()
    visible_text, error = _accessible_visible_text(page, container)
    require(error is None, f"{key}: {error}")
    text = (visible_text or "").strip()
    require(len(text) > 0, f"{key}: unsupported feature has no visible accessible text")
    require(
        spec["label"].search(text) is not None,
        f"{key}: visible accessible text does not name the feature: {text!r}",
    )
    remainder = spec["label"].sub(" ", text)
    require(
        UNAVAILABLE_RE.search(text) is not None,
        f"{key}: visible accessible text does not state unavailability: {text!r}",
    )
    require(
        REASON_RE.search(remainder) is not None,
        f"{key}: visible accessible text does not state a reason for unavailability: {text!r}",
    )
    controls = container.locator(CONTROL_SELECTOR)
    total = controls.count()
    require(total > 0, f"{key}: unsupported feature has no control rendered")
    for index in range(total):
        control = controls.nth(index)
        require(
            _is_disabled(control),
            f"{key}: unsupported feature control #{index} is not disabled",
        )


def _idle_value(label):
    if re.search(r"(^|\s)(off|사용\s*안\s*함)(\s|$)", label, re.I):
        return 0
    match = re.search(r"(\d+)\s*(?:min|minutes?|분)", label, re.I)
    return int(match.group(1)) if match else None


def _find_idle_group(page, panel):
    for testid in (
        "console-idle-signout",
        "console-setting-idle-signout",
        "console-browser-idle-logout",
    ):
        locator = panel.locator(f'[data-testid="{testid}"]')
        if _is_visible(locator):
            return locator.first
    pattern = re.compile(
        r"idle\s*(?:sign[- ]?out|logout|lock)|유휴\s*(?:시)?\s*(?:자동\s*)?(?:잠금|로그아웃|사인아웃)",
        re.I,
    )
    groups = panel.locator('[role="group"]')
    for index in range(groups.count()):
        group = groups.nth(index)
        try:
            if not group.is_visible():
                continue
            aria = (group.get_attribute("aria-label") or "").strip()
            if pattern.search(aria):
                return group
        except Exception:
            continue
    fields = panel.locator(".rc-ap-field")
    for index in range(fields.count()):
        field = fields.nth(index)
        labels = field.locator(".rc-ap-field__label")
        if labels.count() == 0:
            continue
        try:
            if pattern.search((labels.first.inner_text() or "").strip()) is None:
                continue
            group = field.locator('[role="group"], .rc-ap-seg')
            if group.count() > 0 and group.first.is_visible():
                return group.first
        except Exception:
            continue
    return None


def _idle_options(idle_group):
    options = {}
    pressed = []
    buttons = idle_group.locator("button, [role='radio'], [role='checkbox']")
    total = buttons.count()
    require(total >= 2, "idle sign-out control has no selectable durations")
    for index in range(total):
        button = buttons.nth(index)
        if not button.is_visible():
            continue
        text = (button.inner_text() or "").strip()
        aria = (button.get_attribute("aria-label") or "").strip()
        value = _idle_value(f"{text} {aria}".strip())
        if value is None:
            continue
        options[value] = button
        pressed_attr = button.get_attribute("aria-pressed")
        checked = False
        if pressed_attr is not None:
            checked = pressed_attr.strip().lower() == "true"
        else:
            try:
                checked = bool(button.is_checked())
            except Exception:
                checked = False
        if checked:
            pressed.append(value)
    return options, pressed


def check_setting_support(page, origin, expect):
    """Verify standalone saved settings and honest unsupported-setting states.

    Browser idle sign-out must remain usable and persist via shell.save while
    unsupported relay address override, manual sync configuration, and native
    app lock visibly explain why they are unavailable and keep controls disabled.
    """
    page.set_viewport_size({"width": 1280, "height": 720})
    _open_settings(page, origin, expect)
    appearance = page.locator('[data-testid="console-appearance"]')
    expect(appearance).to_be_visible()
    require(
        page.locator('[data-testid="console-appearance-load-error"]').count() == 0,
        "standalone saved settings UI failed to load saved settings",
    )
    expect(page.locator('[data-testid="console-appearance-reset"]')).to_be_visible()
    expect(page.locator('[data-testid="console-appearance-save"]')).to_be_visible()

    for spec in FEATURES:
        panel = _open_security_tab(page, expect)
        container = _feature_container(page, panel, spec)
        if container is None:
            tabs = _appearance_tabs(page, expect)
            for index in range(tabs.count()):
                tab = tabs.nth(index)
                if (tab.get_attribute("aria-selected") or "").strip().lower() == "true":
                    continue
                tab.click()
                page.wait_for_timeout(100)
                current = _tab_panel(page, tab)
                if current.count() == 0:
                    continue
                container = _feature_container(page, current.first, spec)
                if container is not None:
                    break
        require(
            container is not None,
            f"settings UI does not expose the unsupported {spec['key']} control",
        )
        _assert_unavailable_feature(page, expect, container, spec)

    panel = _open_security_tab(page, expect)
    idle_group = _find_idle_group(page, panel)
    require(
        idle_group is not None,
        "supported browser idle sign-out control is missing from the settings security panel",
    )
    expect(idle_group).to_be_visible()
    options, pressed = _idle_options(idle_group)
    require(len(options) >= 2, "idle sign-out control does not expose selectable durations")
    for value, button in options.items():
        expect(button).to_be_visible()
        require(
            not _is_disabled(button),
            f"supported browser idle sign-out option {value} must remain enabled",
        )
    require(len(pressed) == 1, "idle sign-out must mark exactly one selected duration")
    original = pressed[0]
    require(5 in options, "idle sign-out is missing the supported 5 minute browser option")
    target = 5 if original != 5 else 15
    require(target in options, f"idle sign-out is missing the {target} minute browser option")
    target_button = options[target]
    target_button.click()
    expect(target_button).to_have_attribute("aria-pressed", "true")
    save_button = page.locator('[data-testid="console-appearance-save"]')
    require(
        _wait_until(page, lambda: not _is_disabled(save_button)),
        "settings Save button did not become enabled after changing idle sign-out",
    )
    with page.expect_response(_action_predicate(origin, "shell.save")) as save_info:
        save_button.click()
    saved = save_info.value
    require(200 <= saved.status < 300, f"shell.save failed with status {saved.status}")
    saved_banner = page.locator('[data-testid="console-appearance-saved"]')
    expect(saved_banner).to_be_visible()
    saved_text = (saved_banner.inner_text() or "").strip()
    require(
        re.search(r"saved|저장되었습니다|저장됨", saved_text, re.I) is not None,
        f"settings save confirmation is not localized: {saved_text!r}",
    )

    with page.expect_response(_action_predicate(origin, "shell.read")) as read_info:
        page.reload()
    read = read_info.value
    require(200 <= read.status < 300, f"shell.read failed on reload with status {read.status}")
    _wait_settings_ready(page, expect)
    panel = _open_security_tab(page, expect)
    idle_group = _find_idle_group(page, panel)
    require(idle_group is not None, "idle sign-out control disappeared after reload")
    _, reloaded_pressed = _idle_options(idle_group)
    require(
        reloaded_pressed == [target],
        f"idle sign-out persisted selection {reloaded_pressed!r} does not match {target}",
    )

    if original != target:
        options, _ = _idle_options(idle_group)
        original_button = options.get(original)
        require(original_button is not None, f"idle sign-out option {original} is missing after reload")
        original_button.click()
        expect(original_button).to_have_attribute("aria-pressed", "true")
        save_button = page.locator('[data-testid="console-appearance-save"]')
        require(
            _wait_until(page, lambda: not _is_disabled(save_button)),
            "settings Save button did not become enabled when restoring idle sign-out",
        )
        with page.expect_response(_action_predicate(origin, "shell.save")) as restore_info:
            save_button.click()
        restored = restore_info.value
        require(
            200 <= restored.status < 300,
            f"restoring idle sign-out failed with status {restored.status}",
        )
        expect(page.locator('[data-testid="console-appearance-saved"]')).to_be_visible()
