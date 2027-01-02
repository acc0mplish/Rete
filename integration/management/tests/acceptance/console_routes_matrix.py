#!/usr/bin/env python3
"""Headless route x viewport x locale x theme regression matrix for the management console."""

import argparse
import json
import re
import tempfile
import time
from collections import Counter
from pathlib import Path
from urllib.parse import urlsplit

from check import DEVICES, api, require, sign_in, spki_pin
from console_device import bootstrap, console_action, require_shell

WIDTHS = (320, 390, 768, 1280, 1440)
HEIGHT = 720
LANGS = ("ko", "en")
THEMES = ("light", "dark")
MODES = ("normal", "intercepted-503")
ROLE_SUBJECTS = {"admin": "u1", "viewer": "u2", "employee": "u2"}
PRINCIPAL_IDS = {"u1": "m1", "u2": "m2"}
STATUSES = ("pass", "unauthorized", "disabled", "untested", "ERROR")
ALLOWED_ORIGINS = {
    "https://console.localhost:30443",
    "https://console.localhost:9443",
}
ALLOWED_ISSUER_PORTS = {30445, 30449, 9443}
VIEWER_ROUTES = frozenset({"devices", "rooms", "support", "settings"})
EMPLOYEE_ROUTES = frozenset({"devices", "settings"})
EMPLOYEE_DEVICE_IDS = frozenset({"pc1"})
CONSOLE_PATH = "/api/management/console"
ACTION_PATHS = frozenset({
    CONSOLE_PATH,
    "/api/management/rooms",
    "/api/management/support-tickets",
})
RESOURCE_503_TEXT = (
    "Failed to load resource: the server responded with a status of 503 "
    "(Service Unavailable)"
)


def allowed_routes_for(role):
    if role == "admin":
        return set(ROUTE_NAMES)
    if role == "viewer":
        return set(VIEWER_ROUTES)
    return set(EMPLOYEE_ROUTES)

# Route names are fixed; only the documented shell selectors are used here.
ROUTES = {
    "devices": "#/console/devices",
    "groups": "#/console/groups",
    "members": "#/console/members",
    "approval": "#/console/approval",
    "modules": "#/console/modules",
    "audit": "#/console/audit",
    "analytics": "#/console/analytics",
    "terminal": "#/console/terminal",
    "webhooks": "#/console/webhooks",
    "monitoring": "#/console/monitoring",
    "teams": "#/console/teams",
    "rooms": "#/console/rooms",
    "support": "#/console/support",
    "settings": "#/console/settings",
}
ROUTE_NAMES = tuple(ROUTES)

ROUTE_TARGETS = {
    "groups": (("POST", CONSOLE_PATH, "policy.list"),),
    "members": (("POST", CONSOLE_PATH, "access.list"),),
    "approval": (("POST", CONSOLE_PATH, "approval.list"),),
    "modules": (("POST", CONSOLE_PATH, "modules.list"),),
    "audit": (("POST", CONSOLE_PATH, "audit.list"),),
    "analytics": (("POST", CONSOLE_PATH, "analytics.read"),),
    "terminal": (("POST", CONSOLE_PATH, "connection.list"),),
    "webhooks": (("POST", CONSOLE_PATH, "webhook.list"),),
    "settings": (("POST", CONSOLE_PATH, "shell.read"),),
    "monitoring": (
        ("GET", "/api/management/incident-deliveries", None),
        ("GET", "/api/management/software-live", None),
    ),
    "teams": (("GET", "/api/management/team-directory", None),),
    "rooms": (("POST", "/api/management/rooms", "list"),),
    "support": (("POST", "/api/management/support-tickets", "list"),),
}


def route_targets(route_name, role):
    if route_name == "devices":
        if role == "employee":
            return (("POST", CONSOLE_PATH, "employee.list"),)
        return (("GET", "/api/management/clients", None),)
    return ROUTE_TARGETS[route_name]


def target_label(target):
    method, path, action = target
    return f"{method} {path}" + (f"#{action}" if action else "")


def request_action(method, path, post_data):
    if method != "POST" or path not in ACTION_PATHS:
        return None
    try:
        body = json.loads(post_data or "{}")
    except Exception:
        return None
    if not isinstance(body, dict):
        return None
    action = body.get("action")
    return action if isinstance(action, str) else None


def request_descriptor(request):
    parsed = urlsplit(request.url)
    path = parsed.path
    try:
        post_data = request.post_data
    except Exception:
        post_data = None
    return {
        "origin": f"{parsed.scheme}://{parsed.netloc}",
        "method": request.method,
        "path": path,
        "action": request_action(request.method, path, post_data),
    }


def record_matches(record, target):
    method, path, action = target
    return (
        record.get("method") == method
        and record.get("path") == path
        and record.get("action") == action
    )

MASK_SELECTOR = ", ".join((
    "[data-device-id]",
    "[data-user-id], [data-member-id], [data-employee-id]",
    ".ap-email",
    ".ap-name",
    ".rc-profile-name",
    ".rc-facts",
    '.ins-root[data-mode="audit"] tbody td',
    ".team-directory__id",
    ".team-directory__audit-id",
    ".rc-term__host-row",
    ".rp-approval__row details",
    ".webhooks__receiptId",
    '[data-testid="room-join-code"]',
    '[data-testid*="code"]',
    '[data-testid*="token"]',
    '[data-testid*="secret"]',
    '[data-testid*="email"]',
    '[data-testid*="url"]',
    '[data-testid*="link"]',
    '[data-testid*="-id"], [data-testid*="Id"]',
    'a[href*="?"], a[href*="invite"], a[href*="token"], a[href*="code="]',
))

NO_MOTION = """(() => {
    const css = "*, *::before, *::after { animation: none !important; transition: none !important; scroll-behavior: auto !important; }";
    const add = () => {
        const style = document.createElement("style");
        style.textContent = css;
        (document.head || document.documentElement).appendChild(style);
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", add);
    else add();
})();"""

VISIBLE_JS = """const visible = (el) => {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.display !== 'none'
        && style.visibility !== 'hidden' && style.opacity !== '0';
};
const anyVisible = (selector, root = document) =>
    [...root.querySelectorAll(selector)].some(visible);"""

LAYOUT_JS = "() => {" + VISIBLE_JS + """
    if (visible(document.querySelector('.rc-header'))) {
        const buttons = [...document.querySelectorAll('.rc-header .rc-actions button')].filter(visible);
        if (buttons.some((el) => el.title === 'English' || el.title === '한국어')) return 'desktop';
        const more = [...document.querySelectorAll('.rc-more-btn')].filter(visible);
        if (more.length > 0) return 'mobile';
    }
    const sidebar = document.querySelector('.rc-sidebar');
    return visible(sidebar) ? 'sidebar' : false;
}"""

LANGS_JS = "() => {" + VISIBLE_JS + """
    const buttons = [...document.querySelectorAll('.rc-header .rc-actions button[title]')].filter(visible);
    if (buttons.some((el) => el.title === '한국어')) return 'en';
    if (buttons.some((el) => el.title === 'English')) return 'ko';
    return null;
}"""

UI_JS = "([route, role, mode]) => {" + VISIBLE_JS + r"""
    const portal = document.querySelector('.rete-portal');
    const shell = document.querySelector('.rc-shell');
    const host = document.querySelector('.rc-route-host__body');
    const hostVisible = visible(host);
    const forbiddenPages = host && hostVisible ? [...host.querySelectorAll(
        '.rc-page[data-route="forbidden"]:not([data-expired])'
    )].filter(visible) : [];
    const forbiddenPage = forbiddenPages.length === 1 ? forbiddenPages[0] : null;
    const forbidden = !!forbiddenPage
        && [...forbiddenPage.querySelectorAll('[data-testid="console-forbidden"]')].some(visible);
    const surfaceSelector = '.rc-page[data-route], .rc-fleet, [data-testid="employee-desk"]';
    const surfaces = [...document.querySelectorAll(surfaceSelector)].filter(visible);
    const hostSurfaces = host ? [...host.querySelectorAll(surfaceSelector)].filter(visible) : [];
    const forbiddenConflicts = forbidden
        ? hostSurfaces.filter((el) => el !== forbiddenPage
            && !forbiddenPage.contains(el))
        : [];
    const forbiddenOnly = forbidden && forbiddenConflicts.length === 0;
    let root = null;
    if (route === 'devices') {
        const expectedSelector = role === 'employee'
            ? '[data-testid="employee-desk"][data-mode="employee"]'
            : '.rc-fleet';
        const expected = surfaces.filter((el) => el.matches(expectedSelector));
        if (expected.length === 1 && surfaces.length === 1
                && host && expected[0].parentElement === host) {
            root = expected[0];
        }
    } else {
        const expected = surfaces.filter(
            (el) => el.matches('.rc-page[data-route]')
                && el.getAttribute('data-route') === route
        );
        if (expected.length === 1 && surfaces.length === 1
                && host && host.contains(expected[0])) {
            root = expected[0];
        }
    }
    const identityOk = !!root;
    const inRoot = (el) => !!root && (el === root || root.contains(el));
    const inRoute = (el) => {
        if (!host || !host.contains(el)) return false;
        const surface = el.closest(surfaceSelector);
        return !surface || (!!root && surface === root);
    };
    const alerts = [...document.querySelectorAll('[role="alert"]')].filter(visible);
    const localAlerts = alerts.filter(inRoute);
    const unrelatedAlerts = alerts.filter((el) => !inRoute(el));
    const localErrorEls = [...(host ? host.querySelectorAll('[data-testid*="error"]') : [])]
        .filter(visible)
        .filter(inRoute);
    const localError = localAlerts.length > 0 || localErrorEls.length > 0;
    const errorVisible = localError || unrelatedAlerts.length > 0;
    const unavailableEls = [...(host ? host.querySelectorAll('.rc-route-unavailable') : [])]
        .filter(visible)
        .filter(inRoute);
    const unsupported = unavailableEls.length > 0;
    const busySelector = '[aria-busy="true"], [data-loading="true"], '
        + '[data-state="loading"], [role="progressbar"], '
        + '.gp-loading, .rm-loading, .rm-monitoring-loading, '
        + '[data-testid*="loading"], [class*="loading"], '
        + '[class*="spinner"], [class*="skeleton"]';
    const isBusyScope = (scope) => {
        if (!scope) return false;
        if (scope.matches && scope.matches(busySelector)) return true;
        if (scope.getAttribute && (scope.getAttribute('aria-busy') === 'true'
                || scope.getAttribute('data-loading') === 'true'
                || scope.getAttribute('data-state') === 'loading')) return true;
        try {
            return [...scope.querySelectorAll(busySelector)].some(visible);
        } catch (error) {
            return false;
        }
    };
    const loadingTextRe = /\b(?:loading|fetching)\b|불러오는\s*중|로딩\s*중|로드\s*중/i;
    const rowSelectors = [
        '[data-device-id]', '[data-testid="employee-device"]', '[data-room-id]',
        '[data-ticket-id]', '[data-user-id]', '[data-member-id]', '[data-employee-id]',
        '.gp-row', '.rc-cat-row', '.webhooks__row', '.live-rooms-list > li',
        '.support-tickets__row', '.rm-monitoring-list > li', '.rm-monitoring-item-id',
        '[data-testid="software-product"]', '.ap-row', '.rp-approval__row',
        '.team-directory__row', '.rc-term__host-row', 'tbody tr'
    ].join(', ');
    const loadingAncestorSelector = '.gp-loading, .rm-loading, .rm-monitoring-loading, '
        + '[role="progressbar"], [data-testid*="loading"], [class*="loading"], '
        + '[class*="spinner"], [class*="skeleton"]';
    const isLoadingRow = (el) => {
        if (!el) return false;
        if (el.matches && el.matches(busySelector)) return true;
        if (el.closest && el.closest(loadingAncestorSelector)) return true;
        const cls = typeof el.className === 'string' ? el.className : '';
        return /(?:^|\s)(?:skeleton|placeholder)(?:\s|$)/i.test(cls);
    };
    const isPlaceholderRow = (el) => {
        if (!el) return false;
        if (el.classList && el.classList.contains('ins-empty')) return true;
        if (el.matches && el.matches('.support-tickets__empty')) return true;
        if (el.closest && el.closest('.ins-empty')) return true;
        if (el.tagName === 'TR') {
            const cells = [...el.children];
            if (cells.length === 1 && cells[0].tagName === 'TD'
                    && cells[0].classList.contains('ins-empty')) return true;
        }
        return false;
    };
    const privateRows = () => [...document.querySelectorAll(rowSelectors)]
        .filter(visible)
        .filter((el) => !isLoadingRow(el) && !isPlaceholderRow(el));
    const staleRows = privateRows().length;
    const inRootVisible = (el) => visible(el) && inRoot(el);
    const findVisible = (selector) => {
        if (!root) return null;
        try {
            if (root.matches(selector) && visible(root)) return root;
            return [...root.querySelectorAll(selector)].find(inRootVisible) || null;
        } catch (error) {
            return null;
        }
    };
    const findVisibleAll = (selector) => {
        if (!root) return [];
        try {
            const items = [...root.querySelectorAll(selector)].filter(inRootVisible);
            if (root.matches(selector) && visible(root)) items.unshift(root);
            return items;
        } catch (error) {
            return [];
        }
    };
    const visibleSelector = (selector) => !!findVisible(selector);
    const rootText = root ? (root.innerText || '') : '';
    let normalMarker = false;
    let errorMarker = false;
    let analyticsStale = false;
    switch (route) {
    case 'devices':
        if (role === 'employee') {
            normalMarker = visibleSelector('[data-testid="employee-device"]');
            errorMarker = visibleSelector('[data-testid="employee-error"]');
        } else {
            normalMarker = visibleSelector(
                '.rc-fleet-stage[aria-busy="false"] [data-device-id]'
            );
            errorMarker = visibleSelector('.rc-fleet-state[role="alert"]');
        }
        break;
    case 'groups': {
        const list = findVisible('.gp-list');
        const busy = isBusyScope(root) || (list && isBusyScope(list));
        const loadedEmpty = visibleSelector(
            '.gp-state[role="status"]:not(:has(button, .gp-loading))'
        ) && !loadingTextRe.test((rootText || '').trim());
        normalMarker = !busy && (!!list || loadedEmpty);
        errorMarker = visibleSelector('.gp-state-error');
        break;
    }
    case 'members':
        normalMarker = !isBusyScope(root) && visibleSelector('.ap-list-meta');
        errorMarker = visibleSelector('.ap-state-error');
        break;
    case 'approval': {
        const queue = findVisible('.rp-approval__queue');
        if (queue && !isBusyScope(queue)) {
            const items = [...queue.querySelectorAll(
                'tbody tr, tr, [role="row"], [role="listitem"], li, article, '
                + '[data-approval-id], .rp-approval__item, .rp-approval__row, '
                + '.rp-approval__card'
            )].filter((el) => inRootVisible(el)
                && !isLoadingRow(el) && !isPlaceholderRow(el));
            const noPendingRe = /(?:no|nothing)\s+(?:pending|to\s+review|awaiting)|(?:no|zero)\s+(?:open\s+)?(?:approvals?|requests?)|(?:대기|승인|요청|검토할)\s*(?:중인|된|할)?\s*(?:승인|요청|항목)?\s*(?:이|가)?\s*없/i;
            const queueText = (queue.innerText || '').trim();
            normalMarker = items.length > 0
                || (!loadingTextRe.test(queueText) && noPendingRe.test(queueText));
        }
        errorMarker = visibleSelector('.rp-approval__alert');
        break;
    }
    case 'modules':
        normalMarker = !isBusyScope(root) && visibleSelector('.rc-cat-summary');
        errorMarker = visibleSelector('.rc-cat-state.is-error');
        break;
    case 'audit': {
        const wrapReady = findVisibleAll('.ins-table-wrap').some(
            (el) => el.getAttribute('aria-busy') === 'false'
        );
        if (wrapReady && root) {
            const rows = [...root.querySelectorAll('tbody tr')]
                .filter(inRootVisible)
                .filter((el) => !isLoadingRow(el) && !isPlaceholderRow(el));
            normalMarker = rows.length > 0 || visibleSelector('.ins-empty');
        }
        errorMarker = visibleSelector('div.ins-msg--error[role="alert"]:has(button)');
        break;
    }
    case 'analytics': {
        const panels = findVisible('.ins-panels');
        const panelsIdle = !!panels
            && panels.getAttribute('aria-busy') !== 'true'
            && !isBusyScope(panels);
        const meta = findVisible('.ins-meta');
        const metaText = meta ? (meta.innerText || '').trim() : '';
        const metaLoadingRe = /\b(?:loading|fetching)\b|불러오는\s*중|로딩\s*중|로드\s*중/i;
        const metaPlaceholderRe = /^(?:[-—–_.…]+|\?|n\/?a|unknown|null|none|loading|pending|tbd)$/i;
        const metaTimestampRe = /\d{4}[-./]\s*\d{1,2}|\d{1,2}[-./]\s*\d{1,2}|\d{1,2}:\d{2}|(?:19|20)\d{2}|\d+\s*(?:s|m|h|min|mins|minutes?|hours?|seconds?|초|분|시간)\s*(?:ago|전)/i;
        const metaLoaded = !!meta && metaText.length > 0
            && !metaLoadingRe.test(metaText)
            && !metaPlaceholderRe.test(metaText)
            && metaTimestampRe.test(metaText);
        const staleTextRe = /stale|outdated|old(?:er)?\s+(?:device\s+)?(?:data|feedback)|cached\s+data|오래된\s*(?:데이터|정보|피드백)|이전\s*(?:데이터|정보|피드백)|캐시된\s*(?:데이터|정보)/i;
        const warnBadge = findVisibleAll(
            '.ins-badge--warn, [class*="warn"], [class*="stale"], '
            + '[aria-label*="warn" i], [aria-label*="stale" i], '
            + '[data-tone="warn"], [data-tone="warning"], '
            + '[data-state="stale"], [data-state="warn"], '
            + '[data-stale="true"], [data-testid*="warn"], [data-testid*="stale"]'
        ).length > 0 || staleTextRe.test(rootText);
        normalMarker = panelsIdle && metaLoaded;
        analyticsStale = normalMarker && warnBadge;
        errorMarker = visibleSelector('p.ins-msg--error[role="alert"]');
        break;
    }
    case 'terminal': {
        const workspace = findVisible(
            '[data-testid="terminal-workspace"][data-locked="false"]'
        );
        const gate = visibleSelector('[data-testid="terminal-gate"]')
            || visibleSelector('.terminal-gate')
            || visibleSelector('.terminal-workspace__gate')
            || visibleSelector('[data-terminal-gate]');
        const gated = !!workspace && (
            (!!workspace.getAttribute('data-gate')
                && workspace.getAttribute('data-gate') !== 'false')
            || workspace.getAttribute('data-gated') === 'true'
        );
        normalMarker = !!workspace && !gate && !gated && !unsupported;
        errorMarker = visibleSelector('[data-testid="terminal-error"]');
        break;
    }
    case 'webhooks':
        normalMarker = !isBusyScope(root) && (visibleSelector('.webhooks__list')
            || visibleSelector('div.webhooks__empty'));
        errorMarker = visibleSelector('.webhooks__problem[role="alert"]');
        break;
    case 'monitoring': {
        const emptySelector = '.rm-empty, .empty, [data-testid*="empty"], [class*="__empty"]';
        const panelLoaded = (testid) => {
            const panel = findVisible('[data-testid="' + testid + '"]');
            if (!panel || panel.getAttribute('aria-busy') !== 'false') return false;
            if (isBusyScope(panel)) return false;
            if ([...panel.querySelectorAll('[role="alert"]')].some(visible)) return false;
            const items = [...panel.querySelectorAll(
                'tbody tr, tr, [role="row"], [role="listitem"], li, article, '
                + '[data-incident-id], [data-software-id], '
                + '.rm-monitoring-list > li, .rm-monitoring-item-id, '
                + '[data-testid="software-product"], '
                + '[data-testid*="row"], [data-testid*="item"], '
                + '.rm-monitoring-row, .rm-monitoring-item, .rm-monitoring-card'
            )].filter((el) => visible(el) && !isLoadingRow(el) && !isPlaceholderRow(el)
                && !(el.matches && el.matches(emptySelector)));
            const text = (panel.innerText || '').trim();
            const loadingText = loadingTextRe.test(text);
            const emptyRe = /(?:no|zero)\s+(?:active\s+|live\s+|recent\s+|open\s+)?(?:incidents?|software|items?|devices?|products?)|nothing\s+(?:active|live|open|reported)|no\s+data|none\s+(?:active|reported)|(?:이상|장애|사고|소프트웨어|기기|항목|데이터)\s*(?:가|이)?\s*(?:없|없습니다)|없음/i;
            const empty = (!loadingText && (text.includes('표시할 소프트웨어 기기가 없습니다.')
                    || emptyRe.test(text)))
                || [...panel.querySelectorAll(emptySelector)]
                    .some((el) => visible(el) && !isLoadingRow(el));
            if (loadingText && items.length === 0) return false;
            return items.length > 0 || empty;
        };
        normalMarker = panelLoaded('live-incidents') && panelLoaded('live-software');
        const panelError = (testid) => {
            const panel = findVisible('[data-testid="' + testid + '"]');
            if (!panel) return false;
            return [...panel.querySelectorAll('.rm-monitoring-status[role="alert"]')]
                .some(visible);
        };
        errorMarker = panelError('live-incidents') && panelError('live-software');
        break;
    }
    case 'teams': {
        normalMarker = !isBusyScope(root) && visibleSelector('.team-directory__summary');
        const deniedRe = /denied|forbidden|not authorized|not allowed|permission|not permitted|access denied|권한이 없|접근 권한/i;
        const retryRe = /retry|try again|again|refresh|다시\s*시도|재시도|새로고침/i;
        const retryControl = (panel) => [...panel.querySelectorAll(
            'button, [role="button"], a'
        )].some((el) => {
            if (!visible(el)) return false;
            if (el.matches && el.matches(
                '[data-testid*="retry"], [class*="retry"], .team-directory__retry'
            )) return true;
            const label = ((el.innerText || '') + ' '
                + (el.getAttribute('aria-label') || '')).trim();
            return retryRe.test(label);
        });
        errorMarker = findVisibleAll('.team-directory__state-panel[role="alert"]').some(
            (el) => {
                if (!visible(el)) return false;
                if (el.classList.contains('team-directory__state--denied')
                        || el.classList.contains('team-directory__state-panel--denied')
                        || el.getAttribute('data-state') === 'denied') return false;
                if (el.querySelector('.team-directory__state--denied')) return false;
                const text = (el.innerText || '').trim();
                if (deniedRe.test(text)) return false;
                const copy = [...el.querySelectorAll('.team-directory__state-copy p')]
                    .filter((p) => visible(p) && (p.innerText || '').trim().length > 0);
                if (copy.length === 0) return false;
                return retryControl(el);
            }
        );
        break;
    }
    case 'rooms':
        normalMarker = !isBusyScope(root) && visibleSelector('.live-rooms-body');
        errorMarker = visibleSelector('[data-testid="room-load-error"]')
            || visibleSelector('[data-testid="room-error"]');
        break;
    case 'support': {
        const rowEls = findVisibleAll('.support-tickets__row')
            .concat(findVisibleAll('[data-ticket-id]'));
        const rowsWrap = findVisible('.support-tickets__rows');
        const wrapRows = (rowsWrap && !rowsWrap.matches('.support-tickets__row'))
            ? [...rowsWrap.children].filter((el) => visible(el)
                && !isLoadingRow(el) && !isPlaceholderRow(el)
                && !(el.matches && el.matches(
                    '.support-tickets__empty, [data-testid*="empty"]'
                ))) : [];
        const emptyEl = findVisible('.support-tickets__empty, [data-testid*="empty"]');
        const emptyText = emptyEl ? (emptyEl.innerText || '').trim() : '';
        const emptyRe = /no\s+(?:support\s+)?(?:tickets?|requests?|items?)|nothing\s+(?:open|pending)|(?:문의|티켓|요청|접수)\s*(?:가|이)?\s*(?:없|없습니다)|없음/i;
        const busy = isBusyScope(root)
            || (!!rowsWrap && isBusyScope(rowsWrap))
            || (!!emptyEl && (isBusyScope(emptyEl)
                || emptyEl.getAttribute('aria-busy') === 'true'));
        if (!busy) {
            const wrapText = rowsWrap ? (rowsWrap.innerText || '').trim() : '';
            const hasRows = rowEls.length > 0 || wrapRows.length > 0
                || (!!rowsWrap && wrapText.length > 0
                    && !loadingTextRe.test(wrapText) && !emptyRe.test(wrapText));
            if (hasRows) {
                normalMarker = true;
            } else if (emptyEl && emptyText.length > 0
                    && !loadingTextRe.test(emptyText) && emptyRe.test(emptyText)) {
                normalMarker = true;
            } else if (!emptyEl && rootText.length > 0
                    && !loadingTextRe.test(rootText) && emptyRe.test(rootText)) {
                normalMarker = true;
            }
        }
        errorMarker = visibleSelector('[data-testid="ticket-list-error"]');
        break;
    }
    case 'settings': {
        const appearance = findVisible('[data-testid="console-appearance"]');
        const enabledPreset = (el) => {
            if (!visible(el) || !inRootVisible(el)) return false;
            if (el.disabled === true) return false;
            if (el.hasAttribute && el.hasAttribute('disabled')) return false;
            if (el.getAttribute('aria-disabled') === 'true') return false;
            if (el.closest && el.closest('fieldset[disabled], [aria-disabled="true"]')) {
                return false;
            }
            const cls = typeof el.className === 'string' ? el.className : '';
            return !/(?:^|\s)disabled(?:\s|$)/i.test(cls);
        };
        const presets = appearance
            ? [...appearance.querySelectorAll('.rc-ap-preset')].filter(enabledPreset)
            : [];
        normalMarker = !isBusyScope(root)
            && !!appearance
            && presets.length > 0
            && !visibleSelector('[data-testid="console-appearance-loading"]')
            && !visibleSelector('[data-testid="console-appearance-load-error"]');
        errorMarker = visibleSelector('[data-testid="console-appearance-load-error"]');
        break;
    }
    }
    const markerOk = mode === 'intercepted-503' ? errorMarker : normalMarker;
    return {
        portal: visible(portal),
        shell: visible(shell),
        hostVisible,
        forbidden,
        forbiddenOnly,
        forbiddenConflict: forbiddenConflicts.length,
        unsupported,
        errorVisible,
        localError,
        localAlert: localAlerts.length > 0,
        unrelatedAlerts: unrelatedAlerts.length,
        staleRows,
        identityOk,
        normalMarker,
        errorMarker,
        analyticsStale,
        markerOk,
        portalTheme: portal ? portal.getAttribute('data-rete-theme') : null,
        login: anyVisible('[data-testid="sign-in"]'),
    };
}"""

FONTS_JS = """() => new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(true); } };
    const timer = setTimeout(finish, 1500);
    const after = () => {
        clearTimeout(timer);
        requestAnimationFrame(() => requestAnimationFrame(finish));
    };
    if (document.fonts && document.fonts.ready && document.fonts.ready.then) {
        document.fonts.ready.then(after, finish);
    } else {
        after();
    }
})"""

FOCUS_JS = """() => {
    const el = document.activeElement;
    if (!el || el === document.body || el === document.documentElement) return false;
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const visible = rect.width > 0 && rect.height > 0
        && style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
    const inView = rect.bottom > 0 && rect.right > 0
        && rect.top < window.innerHeight && rect.left < window.innerWidth;
    return visible && inView && !!el.closest('.rete-portal, .rc-shell');
}"""


def scrub(value, limit=160):
    text = " ".join(str(value).split())
    text = re.sub(r"https?://\S+", "<url>", text)
    text = re.sub(r"\S*[?#]\S*", "<url-part>", text)
    text = re.sub(r"(?i)\b(bearer|token|code|secret|password)=[^\s&]+", r"\1=<redacted>", text)
    return text[:limit]


def guard_origin(origin):
    require(isinstance(origin, str) and origin == origin.strip() and origin, "fixture origin missing")
    parsed = urlsplit(origin)
    require(parsed.scheme == "https", "fixture origin must use HTTPS")
    require(parsed.port is not None, "fixture origin must include an explicit port")
    require(
        parsed.hostname == "console.localhost"
        and not parsed.username and not parsed.password
        and not parsed.query and not parsed.fragment
        and parsed.path in ("", "/"),
        "fixture origin must not include credentials, query, fragment or path",
    )
    normalized = origin.rstrip("/")
    require(normalized in ALLOWED_ORIGINS, "fixture origin must be an allowed local console origin")
    return normalized


def guard_issuer(issuer):
    require(isinstance(issuer, str) and issuer == issuer.strip() and issuer, "oidc issuer missing")
    parsed = urlsplit(issuer)
    require(parsed.scheme == "https", "oidc issuer must use HTTPS")
    require(
        parsed.hostname == "localhost" and parsed.port in ALLOWED_ISSUER_PORTS
        and not parsed.username and not parsed.password
        and not parsed.query and not parsed.fragment,
        "oidc issuer must be a local https://localhost origin with an allowed port",
    )
    return issuer.rstrip("/")


def parse_selection(value, allowed, label):
    items = [item.strip() for item in value.split(",") if item.strip()]
    require(items, f"{label} selection is empty")
    require(len(items) == len(set(items)), f"duplicate {label} entries")
    for item in items:
        require(item in allowed, f"unknown {label} {item!r}")
    return items


def prepare_output(path):
    path = path.resolve()
    if path.exists():
        require(path.is_dir(), "--output exists and is not a directory")
        require(not any(path.iterdir()), "--output directory must be new or empty")
    else:
        path.mkdir(parents=True)
    return path


def relevant_path(path):
    if not path.startswith("/api/") or path == "/api/management/me":
        return False
    return not path.startswith("/api/auth/")


class Signals:
    """Record only request metadata and status codes; response bodies are never read."""

    def __init__(self, page, origin=None):
        self.page = page
        self.origin = origin
        self.generation = 0
        self.pending = {}
        self.statuses = []
        self.records = []
        self.request_meta = {}
        self.failures = []
        self.failure_count = 0
        self.page_errors = []
        self.page_error_count = 0
        self.console_errors = []
        self.console_error_count = 0
        self.console_records = []
        page.on("request", self._request)
        page.on("response", self._response)
        page.on("requestfinished", self._finished)
        page.on("requestfailed", self._failed)
        page.on("pageerror", self._page_error)
        page.on("console", self._console)

    def reset(self):
        # Keep in-flight request metadata so late responses stay in their old generation.
        self.generation += 1
        self.pending.clear()
        self.statuses.clear()
        self.records.clear()
        self.failures.clear()
        self.failure_count = 0
        self.page_errors.clear()
        self.page_error_count = 0
        self.console_errors.clear()
        self.console_error_count = 0
        self.console_records.clear()

    def current_records(self):
        return [
            record for record in self.records
            if record.get("generation") == self.generation
        ]

    def current_statuses(self):
        return [record["status"] for record in self.current_records()]

    def _tracked(self, url):
        parsed = urlsplit(url)
        if self.origin and f"{parsed.scheme}://{parsed.netloc}" != self.origin:
            return False
        return relevant_path(parsed.path)

    def _meta(self, request):
        if not self._tracked(request.url):
            return None
        desc = request_descriptor(request)
        return {
            "generation": self.generation,
            "origin": desc["origin"],
            "method": desc["method"],
            "path": desc["path"],
            "action": desc["action"],
        }

    @staticmethod
    def _key(meta):
        return (meta["generation"], meta["method"], meta["path"], meta["action"])

    def _stored_meta(self, request):
        entry = self.request_meta.get(id(request))
        if entry is not None and entry[0] is request:
            return entry[1]
        return None

    def _request(self, request):
        meta = self._meta(request)
        if meta is None:
            return
        # Keep the request alive so its id cannot be reused before it finishes.
        self.request_meta[id(request)] = (request, meta)
        key = self._key(meta)
        self.pending[key] = self.pending.get(key, 0) + 1

    def _response(self, response):
        if not self._tracked(response.request.url):
            return
        meta = self._stored_meta(response.request)
        if meta is None:
            meta = self._meta(response.request)
            if meta is None:
                return
        record = dict(meta)
        record["status"] = response.status
        self.records.append(record)
        if meta.get("generation") == self.generation:
            self.statuses.append(response.status)

    def _drop(self, request):
        meta = self._stored_meta(request) or self._meta(request)
        if meta is None:
            return
        key = self._key(meta)
        count = self.pending.get(key, 0)
        if count <= 1:
            self.pending.pop(key, None)
        else:
            self.pending[key] = count - 1

    def _finished(self, request):
        if self._tracked(request.url):
            self._drop(request)
            self.request_meta.pop(id(request), None)

    def _failed(self, request):
        if not self._tracked(request.url):
            return
        meta = self._stored_meta(request) or self._meta(request)
        self._drop(request)
        self.request_meta.pop(id(request), None)
        if meta is None or meta.get("generation") != self.generation:
            return
        reason = request.failure or ""
        # Reloads intentionally cancel earlier route fetches; those are not failures.
        if reason and "net::ERR_ABORTED" in reason:
            return
        self.failure_count += 1
        if len(self.failures) < 5:
            self.failures.append(scrub(reason or "request-failed"))

    def _page_error(self, error):
        self.page_error_count += 1
        if len(self.page_errors) < 5:
            self.page_errors.append(scrub(error))

    def _console(self, message):
        if message.type != "error":
            return
        self.console_error_count += 1
        text = message.text
        if len(self.console_errors) < 5:
            self.console_errors.append(scrub(text))
        origin = None
        path = None
        try:
            location = message.location or {}
            if isinstance(location, dict):
                url = location.get("url")
            else:
                url = getattr(location, "url", None)
        except Exception:
            url = None
        if isinstance(url, str) and url:
            parsed = urlsplit(url)
            if parsed.scheme in ("http", "https") and parsed.netloc:
                origin = f"{parsed.scheme}://{parsed.netloc}"
                path = parsed.path
        self.console_records.append({
            "generation": self.generation,
            "origin": origin,
            "path": path,
            "exact_503": text == RESOURCE_503_TEXT,
        })

    def pending_count(self):
        return sum(self.pending.values())


def read_ui(page, route_name, role, mode):
    return page.evaluate(UI_JS, [route_name, role, mode])


def wait_quiet(page, signals, timeout=8.0):
    deadline = time.monotonic() + timeout
    quiet_since = None
    while True:
        now = time.monotonic()
        if signals.pending_count() == 0:
            if quiet_since is None:
                quiet_since = now
            elif now - quiet_since >= 0.2:
                return True
        else:
            quiet_since = None
        if now >= deadline:
            return False
        page.wait_for_timeout(50)


def settle_route(page, signals, route_name, role, mode, case=None):
    if role == "employee":
        try:
            page.wait_for_function(
                """() => {
                    const shell = document.querySelector('.rc-shell');
                    if (!shell
                            || shell.getAttribute('data-settings-sync') !== 'ready') {
                        return false;
                    }
                    const header = document.querySelector('.rc-header');
                    if (!header) return false;
                    const rect = header.getBoundingClientRect();
                    const style = getComputedStyle(header);
                    return rect.width > 0 && rect.height > 0
                        && style.display !== 'none'
                        && style.visibility !== 'hidden'
                        && style.opacity !== '0';
                }""",
                timeout=8000,
            )
        except Exception:
            pass
    else:
        try:
            page.wait_for_function(LAYOUT_JS, timeout=8000)
        except Exception:
            pass
    deadline = time.monotonic() + 8.0
    quiet_since = None
    settled = False
    while True:
        ui = read_ui(page, route_name, role, mode)
        if mode == "intercepted-503":
            meaningful = (
                ui["forbidden"] or ui["login"] or ui["unsupported"]
                or ui["errorMarker"] or ui["localError"]
                or ui["unrelatedAlerts"] > 0
            )
            if (not meaningful and case is not None
                    and case.get("intercepted", 0) == 0):
                meaningful = (
                    ui["identityOk"] and ui["hostVisible"]
                    and (ui["normalMarker"] or ui["errorMarker"])
                )
        else:
            meaningful = (
                ui["forbidden"] or ui["unsupported"] or ui["login"]
                or ui["normalMarker"] or ui["localError"]
                or ui["unrelatedAlerts"] > 0
            )
        now = time.monotonic()
        if signals.pending_count() == 0 and meaningful:
            if quiet_since is None:
                quiet_since = now
            elif now - quiet_since >= 0.2:
                settled = True
                break
        else:
            quiet_since = None
        if now >= deadline:
            break
        page.wait_for_timeout(50)
    if not settled:
        raise RuntimeError(f"settle deadline exceeded for route {route_name}")
    try:
        page.evaluate(FONTS_JS)
    except Exception:
        pass
    return read_ui(page, route_name, role, mode)


# Root route containers whose horizontal overflow is measured; fixed class names only.
ROOT_OVERFLOW_CLASSES = (
    "rc-main",
    "rc-content",
    "rc-viewport",
    "rc-route-host",
    "rc-route-host__body",
    "rc-page",
    "rc-settings",
    "rc-ap",
)
OVERFLOW_ROUNDING_PX = 1


def overflow_fits(overflow):
    if not isinstance(overflow, dict):
        return False
    doc_scroll = overflow.get("scroll")
    doc_client = overflow.get("client")
    nested = overflow.get("nested")
    for value in (doc_scroll, doc_client, nested):
        if isinstance(value, bool) or not isinstance(value, int):
            return False
    if doc_scroll < 0 or doc_client <= 0 or nested < 0:
        return False
    label = overflow.get("nested_class")
    if label is not None and label not in ROOT_OVERFLOW_CLASSES:
        return False
    return doc_scroll <= doc_client and nested <= OVERFLOW_ROUNDING_PX


def read_overflow(page):
    return page.evaluate(
        """(classes) => {
            const doc = document.documentElement;
            const safeDelta = (value) => {
                if (!Number.isFinite(value)) return 0;
                return Math.max(0, Math.min(Math.round(value), Number.MAX_SAFE_INTEGER));
            };
            let nested = 0;
            let nestedClass = null;
            for (const name of classes) {
                for (const el of document.querySelectorAll('.' + name)) {
                    const rect = el.getBoundingClientRect();
                    const style = getComputedStyle(el);
                    if (!(rect.width > 0 && rect.height > 0)) continue;
                    if (style.display === 'none' || style.visibility === 'hidden'
                            || style.opacity === '0') continue;
                    const delta = safeDelta(el.scrollWidth - el.clientWidth);
                    if (delta > nested) {
                        nested = delta;
                        nestedClass = name;
                    }
                }
            }
            return {
                scroll: safeDelta(doc.scrollWidth),
                client: safeDelta(doc.clientWidth),
                nested,
                nested_class: nestedClass,
            };
        }""",
        list(ROOT_OVERFLOW_CLASSES),
    )


def check_keyboard_focus(page):
    try:
        page.evaluate("() => { const el = document.activeElement; if (el && el.blur) el.blur(); }")
        for _ in range(12):
            page.keyboard.press("Tab")
            if page.evaluate(FOCUS_JS):
                return True
        return False
    except Exception:
        return False


def verify_device_scope(page, role):
    expected_ids = {"pc1", "pc2"} if role == "admin" else {"pc1"}
    deadline = time.monotonic() + 4.0
    state = {}
    while True:
        state = page.evaluate(
            """(devices) => {
                const visible = (el) => {
                    if (!el) return false;
                    const rect = el.getBoundingClientRect();
                    const style = getComputedStyle(el);
                    return rect.width > 0 && rect.height > 0 && style.display !== 'none'
                        && style.visibility !== 'hidden' && style.opacity !== '0';
                };
                const panel = document.querySelector('.rc-fleet');
                if (!panel) return {panel: false};
                const rows = [...panel.querySelectorAll('[data-device-id]')].filter(visible);
                const ids = [...new Set(
                    rows.map((row) => row.getAttribute('data-device-id')).filter(Boolean)
                )];
                const text = panel.innerText || '';
                return {
                    panel: true,
                    ids,
                    pc1: ids.includes('pc1'),
                    pc2: ids.includes('pc2'),
                    pc1Name: text.includes(devices.pc1),
                    pc2Name: text.includes(devices.pc2),
                };
            }""",
            DEVICES,
        )
        if not state.get("panel"):
            return False, "missing-fleet-panel"
        actual_ids = set(state.get("ids") or ())
        if role == "admin":
            if (actual_ids == expected_ids
                    and state["pc1Name"] and state["pc2Name"]):
                return True, None
        elif (actual_ids == expected_ids
                and state["pc1Name"] and not state["pc2Name"]):
            return True, None
        if time.monotonic() >= deadline:
            break
        page.wait_for_timeout(100)
    if role != "admin" and (state.get("pc2") or state.get("pc2Name")):
        return False, "private-device-leaked"
    if role == "admin":
        return False, "admin-device-scope-mismatch"
    if set(state.get("ids") or ()) != expected_ids:
        return False, "viewer-device-id-mismatch"
    return False, "scoped-device-missing"


def is_positive_device_case(role, route_name, mode):
    return route_name == "devices" and role in ("admin", "viewer") and mode == "normal"


def wait_fleet_stage_rows(page, timeout=8.0):
    page.locator(".rc-fleet-stage [data-device-id]").first.wait_for(
        state="visible", timeout=int(timeout * 1000)
    )


def select_all_devices(page, timeout=8.0):
    tab = page.get_by_test_id("fleet-tab-all")
    tab.wait_for(state="visible", timeout=int(timeout * 1000))
    deadline = time.monotonic() + timeout
    while not tab.is_enabled():
        require(time.monotonic() < deadline, "fleet all-devices tab did not become enabled")
        page.wait_for_timeout(50)
    tab.scroll_into_view_if_needed()
    tab.click()


def verify_employee_scope(page, route_name, mode):
    allowed = route_name in EMPLOYEE_ROUTES
    deadline = time.monotonic() + 5.0
    reason = "employee-scope-unverified"
    while True:
        state = page.evaluate(
            """(devices) => {
                const visible = (el) => {
                    if (!el) return false;
                    const rect = el.getBoundingClientRect();
                    const style = getComputedStyle(el);
                    return rect.width > 0 && rect.height > 0 && style.display !== 'none'
                        && style.visibility !== 'hidden' && style.opacity !== '0';
                };
                const desk = document.querySelector('[data-testid="employee-desk"]');
                const deviceEls = [...document.querySelectorAll('[data-testid="employee-device"]')]
                    .filter(visible);
                const pc1 = deviceEls.find((el) => el.getAttribute('data-device-id') === 'pc1');
                const assignedIds = [...new Set(
                    deviceEls.map((el) => el.getAttribute('data-device-id')).filter(Boolean)
                )];
                const allIds = [...new Set(
                    [...document.querySelectorAll('[data-device-id]')]
                        .map((el) => el.getAttribute('data-device-id')).filter(Boolean)
                )];
                const text = document.body ? (document.body.textContent || '') : '';
                const html = document.documentElement ? document.documentElement.outerHTML : '';
                const employeeMarkers = visible(desk)
                    || deviceEls.length > 0
                    || [...document.querySelectorAll(
                        '[data-testid="employee-desk"], [data-testid="employee-device"]'
                    )].some(visible);
                const deviceData = allIds.length > 0
                    || (!!devices.pc1 && (text.includes(devices.pc1) || html.includes(devices.pc1)))
                    || (!!devices.pc2 && (text.includes(devices.pc2) || html.includes(devices.pc2)));
                const pc2 = allIds.includes('pc2')
                    || text.includes('pc2') || html.includes('pc2')
                    || (!!devices.pc2 && (text.includes(devices.pc2) || html.includes(devices.pc2)));
                return {
                    desk: visible(desk),
                    pc1: visible(pc1),
                    pc1Name: !!pc1 && visible(pc1) && (pc1.innerText || '').includes(devices.pc1),
                    fleet: !!document.querySelector('.rc-fleet'),
                    pc2,
                    assignedIds,
                    allIds,
                    employeeMarkers,
                    deviceData,
                };
            }""",
            DEVICES,
        )
        fleet_or_pc2 = state["fleet"] or state["pc2"]
        if not allowed:
            if fleet_or_pc2 or state["allIds"] or state["employeeMarkers"] or state["deviceData"]:
                reason = "forbidden-data-leaked"
            else:
                return True, None
        elif fleet_or_pc2:
            reason = "employee-fleet-or-pc2-leaked"
        elif route_name == "devices" and mode == "normal":
            if set(state["assignedIds"]) != EMPLOYEE_DEVICE_IDS:
                reason = "employee-device-id-mismatch"
            elif set(state["allIds"]) != EMPLOYEE_DEVICE_IDS:
                reason = "employee-device-id-mismatch"
            elif not state["desk"]:
                reason = "employee-desk-missing"
            elif not state["pc1"] or not state["pc1Name"]:
                reason = "employee-device-missing"
            else:
                return True, None
        elif set(state["allIds"]) - EMPLOYEE_DEVICE_IDS:
            reason = "employee-device-id-mismatch"
        else:
            return True, None
        if time.monotonic() >= deadline:
            break
        page.wait_for_timeout(100)
    return False, reason


def verify_forbidden_clean(page):
    state = page.evaluate(
        r"""(devices) => {
            const visible = (el) => {
                if (!el) return false;
                const rect = el.getBoundingClientRect();
                const style = getComputedStyle(el);
                return rect.width > 0 && rect.height > 0 && style.display !== 'none'
                    && style.visibility !== 'hidden' && style.opacity !== '0';
            };
            const busySelector = '[aria-busy="true"], [data-loading="true"], '
                + '[data-state="loading"], [role="progressbar"], '
                + '.gp-loading, .rm-loading, .rm-monitoring-loading, '
                + '[data-testid*="loading"], [class*="loading"], '
                + '[class*="spinner"], [class*="skeleton"]';
            const rowSelectors = [
                '[data-device-id]', '[data-testid="employee-device"]', '[data-room-id]',
                '[data-ticket-id]', '[data-user-id]', '[data-member-id]',
                '[data-employee-id]', '.gp-row', '.rc-cat-row', '.webhooks__row',
                '.live-rooms-list > li', '.support-tickets__row',
                '.rm-monitoring-list > li', '.rm-monitoring-item-id',
                '[data-testid="software-product"]', '.ap-row', '.rp-approval__row',
                '.team-directory__row', '.rc-term__host-row', 'tbody tr'
            ].join(', ');
            const loadingAncestorSelector = '.gp-loading, .rm-loading, '
                + '.rm-monitoring-loading, [role="progressbar"], '
                + '[data-testid*="loading"], [class*="loading"], '
                + '[class*="spinner"], [class*="skeleton"]';
            const isLoadingRow = (el) => {
                if (!el) return false;
                if (el.matches && el.matches(busySelector)) return true;
                if (el.closest && el.closest(loadingAncestorSelector)) return true;
                const cls = typeof el.className === 'string' ? el.className : '';
                return /(?:^|\s)(?:skeleton|placeholder)(?:\s|$)/i.test(cls);
            };
            const isPlaceholderRow = (el) => {
                if (!el) return false;
                if (el.classList && el.classList.contains('ins-empty')) return true;
                if (el.matches && el.matches('.support-tickets__empty')) return true;
                if (el.closest && el.closest('.ins-empty')) return true;
                if (el.tagName === 'TR') {
                    const cells = [...el.children];
                    if (cells.length === 1 && cells[0].tagName === 'TD'
                            && cells[0].classList.contains('ins-empty')) return true;
                }
                return false;
            };
            const rows = [...document.querySelectorAll(rowSelectors)]
                .filter(visible)
                .filter((el) => !isLoadingRow(el) && !isPlaceholderRow(el)).length;
            const employee = [...document.querySelectorAll(
                '[data-testid="employee-desk"], [data-testid="employee-device"]'
            )].some(visible);
            const text = document.body ? (document.body.innerText || '') : '';
            const names = [devices.pc1, devices.pc2].filter(
                (name) => name && text.includes(name)
            );
            const host = document.querySelector('.rc-route-host__body');
            const hostVisible = visible(host);
            const forbiddenPages = host && hostVisible ? [...host.querySelectorAll(
                '.rc-page[data-route="forbidden"]:not([data-expired])'
            )].filter(visible) : [];
            const forbiddenPage = forbiddenPages.length === 1 ? forbiddenPages[0] : null;
            const forbidden = !!forbiddenPage
                && [...forbiddenPage.querySelectorAll(
                    '[data-testid="console-forbidden"]'
                )].some(visible);
            const surfaceSelector = '.rc-page[data-route], .rc-fleet, '
                + '[data-testid="employee-desk"]';
            const extraSurfaces = forbidden ? [...host.querySelectorAll(surfaceSelector)]
                .filter(visible)
                .filter((el) => el !== forbiddenPage && !forbiddenPage.contains(el))
                .length : 0;
            return {rows, employee, names, forbidden, extraSurfaces};
        }""",
        DEVICES,
    )
    if state["rows"] or state["employee"] or state["names"]:
        return False, "forbidden-data-leaked"
    if not state["forbidden"]:
        return False, "forbidden-surface-missing"
    if state["extraSurfaces"]:
        return False, "forbidden-extra-surface"
    return True, None


def verify_role(session, role, subject):
    require(isinstance(session, dict), "session body missing")
    principal = session.get("principal")
    require(
        isinstance(principal, dict) and isinstance(principal.get("id"), str) and principal["id"],
        f"{subject} session principal missing",
    )
    expected_principal = PRINCIPAL_IDS.get(subject)
    if expected_principal is not None:
        require(
            principal["id"] == expected_principal,
            f"{subject} principal id is {principal['id']!r}, expected {expected_principal!r}",
        )
    organization = session.get("organization")
    require(
        isinstance(organization, dict) and organization.get("label"),
        f"{subject} organization membership missing",
    )
    actual = principal.get("role")
    permissions = session.get("permissions")
    duty = session.get("duty")
    if role == "admin":
        require(actual == "admin", f"{subject} is not an administrator (role={actual!r})")
    elif role == "viewer":
        require(actual == "viewer", f"{subject} is not a viewer (role={actual!r})")
        require(not duty, f"{subject} plain viewer unexpectedly has duty {duty!r}")
        require(
            isinstance(permissions, dict) and not permissions.get("organization"),
            f"{subject} viewer unexpectedly has organization permission",
        )
    else:
        require(
            actual == "viewer",
            f"{subject} employee principal role is {actual!r}, expected 'viewer'",
        )
        require(isinstance(duty, dict), f"{subject} employee duty missing")
        require(duty.get("role") == "employee", f"{subject} duty role is not employee (duty={duty!r})")
        for flag in ("active", "assigned"):
            if flag in duty:
                require(duty[flag] is True, f"{subject} employee duty is not {flag}")
        status = duty.get("status")
        if status is not None:
            require(
                isinstance(status, str) and status.lower() in {"active", "assigned"},
                f"{subject} employee duty status is {status!r}",
            )
        require(
            isinstance(permissions, dict) and len(permissions) >= 2,
            f"{subject} employee permissions are missing",
        )
        for key, value in sorted(permissions.items()):
            require(
                value is False,
                f"{subject} employee permission {key} is {value!r}, expected false",
            )


def verify_session(page, role, subject=None):
    if subject is None:
        subject = ROLE_SUBJECTS[role]
    session = api(page, "/me")
    verify_role(session, role, subject)
    return session


def first_visible(page, locator, tries=60):
    for _ in range(tries):
        try:
            total = locator.count()
        except Exception:
            total = 0
        for index in range(total):
            item = locator.nth(index)
            try:
                if item.is_visible():
                    return item
            except Exception:
                pass
        page.wait_for_timeout(50)
    return None


def page_origin(page):
    parsed = urlsplit(page.url)
    return f"{parsed.scheme}://{parsed.netloc}"


def require_console_origin(page, origin, context):
    actual = page_origin(page)
    require(actual == origin, f"{context} left console origin ({scrub(actual)})")


def wait_reloaded_shell(page, lang, theme):
    expected_label = "Console navigation" if lang == "en" else "콘솔 탐색"
    try:
        page.wait_for_selector(
            '.rc-shell[data-settings-sync="ready"]', state="attached", timeout=12000
        )
        page.wait_for_function(
            """([label, theme]) => {
                const shell = document.querySelector('.rc-shell');
                const sidebar = document.querySelector('.rc-sidebar');
                const portal = document.querySelector('.rete-portal');
                return !!shell
                    && shell.getAttribute('data-settings-sync') === 'ready'
                    && !!sidebar
                    && sidebar.getAttribute('aria-label') === label
                    && !!portal
                    && portal.getAttribute('data-rete-theme') === theme;
            }""",
            arg=[expected_label, theme],
            timeout=12000,
        )
    except Exception as error:
        raise RuntimeError(f"reloaded console shell not synced: {scrub(error)}")


def verify_active(page, expect, lang, theme, role=None):
    wait_reloaded_shell(page, lang, theme)
    expected_label = "Console navigation" if lang == "en" else "콘솔 탐색"
    sidebar = page.locator(".rc-sidebar").first
    expect(sidebar).to_have_attribute("aria-label", expected_label, timeout=12000)
    portal = page.locator(".rete-portal")
    expect(portal).to_be_visible()
    expect(portal).to_have_attribute("data-rete-theme", theme, timeout=12000)
    if role == "employee":
        return
    layout = page.wait_for_function(LAYOUT_JS, timeout=12000).json_value()
    if layout == "mobile":
        more = first_visible(page, page.locator(".rc-more-btn"))
        require(more is not None, "mobile more button is not visible")
        expect(more).to_be_visible()
        more.click()
        popup = page.locator(".rc-more-pop").first
        expect(popup).to_be_visible()
        current_label = "영어로 전환" if lang == "ko" else "Switch to Korean"
        language = first_visible(page, popup.get_by_role("button", name=current_label, exact=True))
        require(language is not None, f"mobile language control {current_label!r} is not visible")
        expect(language).to_be_visible()
        close_more(page, expect)
    else:
        require(layout == "desktop", "console language controls did not become visible")
        current = page.evaluate(LANGS_JS)
        require(current == lang, f"active language is {current!r}, expected {lang!r}")


def close_more(page, expect):
    popup = page.locator(".rc-more-pop").first
    for _ in range(2):
        if not (popup.count() and popup.is_visible()):
            break
        page.keyboard.press("Escape")
        page.wait_for_timeout(100)
    if popup.count() and popup.is_visible():
        more = first_visible(page, page.locator(".rc-more-btn"), tries=20)
        if more is not None:
            more.click()
            page.wait_for_timeout(100)
    expect(popup).to_be_hidden(timeout=3000)


def read_shell(page, state):
    shell = console_action(page, state, "shell.read", {})
    require_shell(shell)
    require(isinstance(shell.get("settings"), dict), "shell settings missing")
    require(shell.get("revision") is not None, "shell revision missing")
    return shell


def untouched_settings(settings, changed_keys):
    return {key: value for key, value in settings.items() if key not in changed_keys}


def save_preferences(page, state, settings, expected_revision=None):
    shell = read_shell(page, state)
    if expected_revision is not None:
        require(
            shell["revision"] == expected_revision,
            f"concurrent shell modification before save "
            f"(revision={shell['revision']!r}, expected={expected_revision!r})",
        )
    saved = console_action(
        page, state, "shell.save", {"revision": shell["revision"], "settings": settings}
    )
    require_shell(saved)
    require(isinstance(saved.get("settings"), dict), "saved shell settings missing")
    require(saved.get("revision") is not None, "saved shell revision missing")
    if saved["revision"] == shell["revision"]:
        require(
            all(shell["settings"].get(key) == value for key, value in settings.items()),
            f"shell revision did not advance after changing preferences "
            f"(revision={shell['revision']!r})",
        )
    for key, value in settings.items():
        require(saved["settings"].get(key) == value, f"shell preference {key} was not saved")
    require(
        untouched_settings(saved["settings"], set(settings))
        == untouched_settings(shell["settings"], set(settings)),
        "concurrent shell preferences were clobbered while saving language/theme",
    )
    after = read_shell(page, state)
    require(
        after["revision"] == saved["revision"],
        f"concurrent shell modification after save "
        f"(revision={after['revision']!r}, saved={saved['revision']!r})",
    )
    require(
        after["settings"] == saved["settings"],
        "shell settings changed concurrently after save",
    )
    return after


def restore_preferences(page, original, owned_revision):
    _, state = bootstrap(page)
    shell = read_shell(page, state)
    if owned_revision is None:
        return {"ok": True, "skipped": "nothing-owned"}
    if shell["revision"] != owned_revision:
        raise RuntimeError(
            f"concurrent shell modification before restore "
            f"(revision={shell['revision']!r}, expected={owned_revision!r})"
        )
    changed = {
        key: original[key] for key in ("language", "theme")
        if shell["settings"].get(key) != original.get(key)
    }
    if not changed:
        return {"ok": True, "skipped": "unchanged"}
    restored = console_action(
        page, state, "shell.save", {"revision": owned_revision, "settings": changed}
    )
    require_shell(restored)
    require(isinstance(restored.get("settings"), dict), "restored shell settings missing")
    require(restored.get("revision") is not None, "restored shell revision missing")
    require(
        restored["revision"] != owned_revision,
        f"shell revision did not advance while restoring (revision={owned_revision!r})",
    )
    for key, value in changed.items():
        require(
            restored["settings"].get(key) == value,
            f"original shell preference {key} was not restored",
        )
    untouched = untouched_settings(shell["settings"], set(changed))
    require(
        untouched_settings(restored["settings"], set(changed)) == untouched,
        "concurrent shell preferences were clobbered while restoring language/theme",
    )
    after = read_shell(page, state)
    require(
        after["revision"] == restored["revision"],
        f"concurrent shell modification during restore "
        f"(revision={after['revision']!r}, restored={restored['revision']!r})",
    )
    require(
        after["settings"] == restored["settings"],
        "shell settings changed concurrently during restore",
    )
    return {"ok": True, "restored": sorted(changed)}


def make_503_handler(case, targets, origin, signals, page, route_href):
    def handler(route):
        if not case.get("active"):
            route.continue_()
            return
        request = route.request
        desc = request_descriptor(request)
        if desc["origin"] != origin:
            route.continue_()
            return
        if signals.generation != case.get("generation"):
            route.continue_()
            return
        fragment = urlsplit(page.url).fragment
        if route_href.startswith("#") and fragment != route_href[1:]:
            route.continue_()
            return
        if not any(record_matches(desc, target) for target in targets):
            route.continue_()
            return
        case["intercepted"] += 1
        case["owned"].append({
            "generation": signals.generation,
            "method": desc["method"],
            "path": desc["path"],
            "action": desc["action"],
            "status": 503,
        })
        route.fulfill(status=503, content_type="application/json", body='{"code":"unavailable"}')
    return handler


def target_verdict(signals, case, role, route, mode):
    targets = route_targets(route, role)
    records = signals.current_records()
    owned = case.get("owned", [])
    owned_generation = [
        item for item in owned if item.get("generation") == signals.generation
    ]
    if mode == "normal":
        for target in targets:
            hits = [record for record in records if record_matches(record, target)]
            if not hits:
                return False, f"target-request-missing:{target_label(target)}"
            if any(not (200 <= record.get("status", 0) < 300) for record in hits):
                return False, f"target-not-2xx:{target_label(target)}"
        return True, None

    for target in targets:
        intercepts = [
            item for item in owned_generation if record_matches(item, target)
        ]
        responses = [record for record in records if record_matches(record, target)]
        if not intercepts:
            return False, f"target-not-intercepted:{target_label(target)}"
        if any(item.get("status") != 503 for item in intercepts):
            return False, f"owned-intercept-not-503:{target_label(target)}"
        if not responses:
            return False, f"target-response-missing:{target_label(target)}"
        if any(record.get("status") != 503 for record in responses):
            return False, f"target-not-503:{target_label(target)}"
    statuses = signals.current_statuses()
    if any(status >= 500 and status != 503 for status in statuses):
        return False, "unexpected-5xx"
    if statuses.count(503) != len(owned_generation):
        return False, "unowned-503"
    if len(owned_generation) != len(owned):
        return False, "stale-interception"
    return True, None


def forbidden_target_success(signals, role, route):
    if route == "settings":
        return False
    targets = route_targets(route, role)
    for record in signals.current_records():
        status = record.get("status", 0)
        if 200 <= status < 300 and any(
            record_matches(record, target) for target in targets
        ):
            return True
    return False


def read_stale(page):
    return page.evaluate(
        """(devices) => {
            const text = document.body ? (document.body.innerText || '') : '';
            return [devices.pc1, devices.pc2].filter((name) => name && text.includes(name));
        }""",
        DEVICES,
    )


def make_origin_guard(allowed_origins, blocked):
    allowed = set(allowed_origins)

    def handler(route):
        parsed = urlsplit(route.request.url)
        if parsed.scheme not in ("http", "https"):
            route.continue_()
            return
        origin = f"{parsed.scheme}://{parsed.netloc}"
        if origin in allowed:
            route.continue_()
            return
        blocked["blocked"] = blocked.get("blocked", 0) + 1
        route.abort("blockedbyclient")

    return handler


def nonfixture_pattern(allowed_origins):
    alternatives = "|".join(re.escape(origin) for origin in sorted(allowed_origins))
    return re.compile(r"^(?!(?:" + alternatives + r")(?:/|$))https?://")


def console_error_breakdown(signals, case, mode):
    records = [
        record for record in signals.console_records
        if record.get("generation") == signals.generation
    ]
    allowed = 0
    if mode == "intercepted-503":
        owned = [
            item for item in case.get("owned", [])
            if item.get("generation") == signals.generation
            and item.get("status") == 503
        ]
        remaining = Counter(item.get("path") for item in owned)
        for record in records:
            path = record.get("path")
            if (record.get("exact_503")
                    and record.get("origin") == signals.origin
                    and path in remaining and remaining[path] > 0):
                remaining[path] -= 1
                allowed += 1
    total = max(len(records), signals.console_error_count)
    return allowed, max(total - allowed, 0)


def classify(role, route, mode, signals, ui, overflow_ok, focus_ok, theme_ok,
             device_ok, device_reason, case, stale, employee_ok,
             employee_reason, forbidden_ok=True, forbidden_reason=None,
             hash_ok=True):
    statuses = signals.current_statuses()
    http_5xx = any(status >= 500 for status in statuses)
    denied_503 = any(status == 503 for status in statuses)
    unexpected_5xx = any(
        status >= 500 and not (mode == "intercepted-503" and status == 503)
        for status in statuses
    )
    http_401 = any(status == 401 for status in statuses)
    http_403 = any(status == 403 for status in statuses)
    http_missing = any(status == 404 for status in statuses)
    http_other = any(
        400 <= status < 500 and status not in (401, 403, 404) for status in statuses
    )
    _, unexpected_console = console_error_breakdown(signals, case, mode)
    regressions = []
    if signals.page_error_count or signals.page_errors:
        regressions.append("page-error")
    if signals.failure_count or signals.failures:
        regressions.append("request-failed")
    if unexpected_console > 0:
        regressions.append("console-error")
    if not overflow_ok:
        regressions.append("horizontal-overflow")
    if not focus_ok:
        regressions.append("keyboard-focus")
    if not theme_ok:
        regressions.append("theme-mismatch")

    allowed = route in allowed_routes_for(role)
    intercepted = case.get("intercepted", 0)
    if not ui["portal"] or not ui["shell"]:
        status, reason = ("ERROR", "session-lost") if ui["login"] else ("ERROR", "console-shell-missing")
    elif ui["login"]:
        status, reason = "ERROR", "session-lost"
    elif http_401:
        status, reason = "ERROR", "session-expired"
    elif mode == "normal":
        if not allowed:
            if denied_503:
                status, reason = "ERROR", "denied-503"
            elif http_5xx:
                status, reason = "ERROR", "http-5xx"
            elif http_other:
                status, reason = "ERROR", "http-client-error"
            elif ui["forbidden"]:
                if ui.get("forbiddenConflict"):
                    status, reason = "ERROR", "forbidden-extra-surface"
                elif forbidden_target_success(signals, role, route):
                    status, reason = "ERROR", "forbidden-protected-success"
                elif not hash_ok:
                    status, reason = "ERROR", "wrong-url-hash"
                elif not forbidden_ok:
                    status, reason = "ERROR", forbidden_reason or "forbidden-data-leaked"
                elif ui["unrelatedAlerts"]:
                    status, reason = "ERROR", "unrelated-alert"
                else:
                    status, reason = "unauthorized", "forbidden-ui"
            elif not ui["hostVisible"]:
                status, reason = "ERROR", "route-host-missing"
            else:
                status, reason = "ERROR", "forbidden-ui-missing"
        elif http_5xx:
            status, reason = "ERROR", "http-5xx"
        elif ui["forbidden"]:
            status, reason = "ERROR", "unexpected-forbidden"
        elif http_403:
            status, reason = "ERROR", "http-forbidden-without-denial"
        elif http_other:
            status, reason = "ERROR", "http-client-error"
        elif not ui["hostVisible"]:
            status, reason = "ERROR", "route-host-missing"
        elif not ui["identityOk"]:
            status, reason = "ERROR", "wrong-route-page"
        elif ui["unsupported"]:
            if ui["unrelatedAlerts"]:
                status, reason = "ERROR", "unrelated-alert"
            else:
                status, reason = "ERROR", "unexpected-unsupported"
        elif http_missing:
            status, reason = "ERROR", "http-not-found"
        elif ui["unrelatedAlerts"]:
            status, reason = "ERROR", "unrelated-alert"
        elif ui["errorVisible"] or ui["errorMarker"]:
            status, reason = "ERROR", "unexpected-error-ui"
        elif not ui["normalMarker"]:
            status, reason = "ERROR", "missing-loaded-marker"
        else:
            target_ok, target_reason = target_verdict(
                signals, case, role, route, mode
            )
            if not target_ok:
                status, reason = "ERROR", target_reason
            elif route == "devices" and role != "employee" and not device_ok:
                status, reason = "ERROR", device_reason or "device-scope-mismatch"
            else:
                status, reason = "pass", "healthy"
    else:
        if not allowed:
            if denied_503:
                status, reason = "ERROR", "denied-503"
            elif http_5xx:
                status, reason = "ERROR", "http-5xx"
            elif http_other:
                status, reason = "ERROR", "http-client-error"
            elif ui["forbidden"]:
                if ui.get("forbiddenConflict"):
                    status, reason = "ERROR", "forbidden-extra-surface"
                elif forbidden_target_success(signals, role, route):
                    status, reason = "ERROR", "forbidden-protected-success"
                elif not hash_ok:
                    status, reason = "ERROR", "wrong-url-hash"
                elif not forbidden_ok:
                    status, reason = "ERROR", forbidden_reason or "forbidden-data-leaked"
                elif ui["unrelatedAlerts"]:
                    status, reason = "ERROR", "unrelated-alert"
                else:
                    status, reason = "unauthorized", "forbidden-ui"
            elif not ui["hostVisible"]:
                status, reason = "ERROR", "route-host-missing"
            else:
                status, reason = "ERROR", "forbidden-ui-missing"
        elif unexpected_5xx:
            status, reason = "ERROR", "http-5xx"
        elif ui["forbidden"]:
            status, reason = "ERROR", "unexpected-forbidden"
        elif http_403:
            status, reason = "ERROR", "http-forbidden-without-denial"
        elif http_other:
            status, reason = "ERROR", "http-client-error"
        elif intercepted == 0:
            if ui["unrelatedAlerts"]:
                status, reason = "ERROR", "unrelated-alert"
            elif ui["unsupported"]:
                status, reason = "ERROR", (
                    "unexpected-unsupported" if ui["identityOk"]
                    else "wrong-route-page"
                )
            else:
                status, reason = "ERROR", "no-interceptable-request"
        elif not ui["hostVisible"]:
            status, reason = "ERROR", "route-host-missing"
        elif stale:
            status, reason = "ERROR", "stale-row"
        elif not ui["identityOk"]:
            status, reason = "ERROR", "wrong-route-page"
        elif ui["unrelatedAlerts"]:
            status, reason = "ERROR", "unrelated-alert"
        elif ui["unsupported"]:
            status, reason = "ERROR", "unexpected-unsupported"
        else:
            target_ok, target_reason = target_verdict(
                signals, case, role, route, mode
            )
            if not target_ok:
                status, reason = "ERROR", target_reason
            elif not ui["errorMarker"]:
                status, reason = "ERROR", "missing-failure-marker"
            else:
                status, reason = "pass", "intercepted-503-reflected"

    if (status == "pass" and mode == "normal" and route == "analytics"
            and ui.get("analyticsStale")):
        reason = "healthy-stale-data"
    base_status = status
    if not allowed and not forbidden_ok and status != "ERROR":
        status, reason = "ERROR", forbidden_reason or "forbidden-data-leaked"
    if role == "employee" and not employee_ok and status != "ERROR":
        status, reason = "ERROR", employee_reason or "employee-scope-mismatch"
    if regressions:
        extra = ",".join(regressions)
        reason = extra if reason in ("healthy", None) else f"{reason}+{extra}"
        status = "ERROR"
    return status, reason, status != "ERROR", base_status


def take_screenshot(page, path):
    path = Path(path)
    temp = path.with_name(path.stem + ".masked" + path.suffix)
    try:
        if temp.exists():
            temp.unlink()
        mask = page.locator(MASK_SELECTOR)
        mask.count()
        page.screenshot(
            path=str(temp),
            animations="disabled",
            mask=[mask],
            mask_color="#111827",
        )
        require(temp.is_file() and temp.stat().st_size > 0, "screenshot missing")
        temp.replace(path)
    except Exception:
        for candidate in (temp,):
            try:
                if candidate.exists():
                    candidate.unlink()
            except OSError:
                pass
        try:
            if path.exists():
                path.unlink()
        except OSError:
            pass
        raise


def make_entry(role, route, width, lang, theme, mode, status, reason, ok, base_status,
               screenshot, signals, case, overflow, overflow_ok, focus_ok, theme_ok,
               device_ok, device_reason, ui):
    entry = {
        "id": f"{role}/{route}/{width}/{lang}/{theme}/{mode}",
        "role": role,
        "route": route,
        "width": width,
        "lang": lang,
        "theme": theme,
        "mode": mode,
        "status": status,
        "ok": ok,
        "reason": reason,
        "screenshot": screenshot,
        "intercepted": case["intercepted"],
        "owned_intercepts": [
            dict(item) for item in case.get("owned", [])
        ],
        "http": {
            str(key): value
            for key, value in sorted(Counter(signals.current_statuses()).items())
        },
        "page_errors": list(signals.page_errors),
        "page_error_count": signals.page_error_count,
        "request_failures": list(signals.failures),
        "request_failure_count": signals.failure_count,
        "console_errors": list(signals.console_errors),
        "console_error_count": signals.console_error_count,
        "overflow": dict(overflow) if isinstance(overflow, dict) else overflow,
        "overflow_ok": overflow_ok,
        "focus_ok": focus_ok,
        "theme_ok": theme_ok,
        "device_ok": device_ok,
        "device_reason": device_reason,
    }
    if base_status is not None and base_status != status:
        entry["observed"] = base_status
    if ui is not None:
        entry["forbidden"] = ui.get("forbidden")
        entry["unsupported"] = ui.get("unsupported")
        entry["errorVisible"] = ui.get("errorVisible")
        entry["normalMarker"] = ui.get("normalMarker")
        entry["errorMarker"] = ui.get("errorMarker")
        if route == "analytics":
            entry["staleData"] = bool(ui.get("analyticsStale"))
            if entry["staleData"]:
                entry["dataFreshness"] = "stale-old-device-feedback"
    return entry


def run_case(page, origin, pattern, role, route_name, width, lang, theme, mode,
             output, signals, blocked):
    href = ROUTES[route_name]
    name = f"console-routes-{role}-{route_name}-{width}-{lang}-{theme}-{mode}.png"
    path = output / name
    case = {
        "intercepted": 0,
        "owned": [],
        "active": False,
        "generation": signals.generation,
    }
    handler = None
    allowed = route_name in allowed_routes_for(role)
    targets = route_targets(route_name, role)
    signals.reset()
    try:
        page.set_viewport_size({"width": width, "height": HEIGHT})
        if mode == "intercepted-503" and allowed:
            if route_name == "settings":
                page.goto(origin + "/#/console/devices", wait_until="load")
                page.reload(wait_until="load")
                wait_reloaded_shell(page, lang, theme)
                verify_session(page, role)
                wait_quiet(page, signals)
                signals.reset()
                case["generation"] = signals.generation
                handler = make_503_handler(
                    case, targets, origin, signals, page, href
                )
                page.route(pattern, handler)
                case["active"] = True
                page.evaluate(
                    "(hash) => { window.location.hash = hash; }", href
                )
            else:
                page.goto(origin + "/" + href, wait_until="load")
                wait_quiet(page, signals)
                signals.reset()
                case["generation"] = signals.generation
                handler = make_503_handler(
                    case, targets, origin, signals, page, href
                )
                page.route(pattern, handler)
                case["active"] = True
                page.reload(wait_until="load")
                wait_reloaded_shell(page, lang, theme)
                verify_session(page, role)
        else:
            page.goto(origin + "/" + href, wait_until="load")
            wait_quiet(page, signals)
            signals.reset()
            page.reload(wait_until="load")
            wait_reloaded_shell(page, lang, theme)
            verify_session(page, role)
        if is_positive_device_case(role, route_name, mode):
            wait_fleet_stage_rows(page)
        ui = settle_route(page, signals, route_name, role, mode, case)
        overflow = read_overflow(page)
        overflow_ok = overflow_fits(overflow)
        focus_ok = check_keyboard_focus(page)
        try:
            page.evaluate("() => { const el = document.activeElement; if (el && el.blur) el.blur(); window.scrollTo(0, 0); }")
        except Exception:
            pass
        if ui["portal"]:
            theme_ok = ui["portalTheme"] == theme
        else:
            theme_ok = True
        stale = False
        if mode == "intercepted-503":
            stale = ui["staleRows"] > 0
            if route_name == "devices":
                stale = stale or bool(read_stale(page))
        hash_ok = urlsplit(page.url).fragment == ROUTES[route_name][1:]
        employee_ok, employee_reason = True, None
        if role == "employee":
            employee_ok, employee_reason = verify_employee_scope(page, route_name, mode)
        forbidden_ok, forbidden_reason = True, None
        if not allowed and ui["forbidden"]:
            forbidden_ok, forbidden_reason = verify_forbidden_clean(page)
        device_ok, device_reason = True, None
        if (mode == "normal" and route_name == "devices" and role != "employee"
                and ui["portal"] and not ui["forbidden"] and not ui["unsupported"]
                and not ui["errorVisible"]):
            if is_positive_device_case(role, route_name, mode):
                select_all_devices(page)
            device_ok, device_reason = verify_device_scope(page, role)
        require_console_origin(
            page, origin, f"case {role}/{route_name}/{width}/{lang}/{theme}/{mode}"
        )
        require(
            blocked.get("blocked", 0) == 0,
            f"non-allowed origin request blocked ({blocked.get('blocked', 0)})",
        )
        status, reason, ok, base_status = classify(
            role, route_name, mode, signals, ui, overflow_ok, focus_ok, theme_ok,
            device_ok, device_reason, case, stale,
            employee_ok, employee_reason, forbidden_ok, forbidden_reason,
            hash_ok,
        )
        screenshot = None
        try:
            take_screenshot(page, path)
            require(path.is_file() and path.stat().st_size > 0, "screenshot missing")
            screenshot = name
        except Exception as error:
            status, ok = "ERROR", False
            reason = f"screenshot-failed: {scrub(error)}"
        entry = make_entry(
            role, route_name, width, lang, theme, mode, status, reason, ok, base_status,
            screenshot, signals, case, overflow, overflow_ok, focus_ok, theme_ok,
            device_ok, device_reason, ui,
        )
    except Exception as error:
        screenshot = None
        try:
            take_screenshot(page, path)
            if path.is_file() and path.stat().st_size > 0:
                screenshot = name
        except Exception:
            pass
        entry = make_entry(
            role, route_name, width, lang, theme, mode, "ERROR",
            f"exception: {scrub(error)}", False, None, screenshot, signals, case,
            None, None, None, None, None, None, None,
        )
    finally:
        case["active"] = False
        if handler is not None:
            try:
                page.unroute(pattern)
            except Exception:
                pass
    return entry


def summarize(entries):
    counts = Counter(entry["status"] for entry in entries)
    by_mode = {}
    for mode in MODES:
        mode_counts = Counter(entry["status"] for entry in entries if entry["mode"] == mode)
        by_mode[mode] = {status: mode_counts.get(status, 0) for status in STATUSES}
    failed = sum(1 for entry in entries if not entry["ok"])
    return {
        "total": len(entries),
        "ok": len(entries) - failed,
        "failed": failed,
        "pass": counts.get("pass", 0),
        "unauthorized": counts.get("unauthorized", 0),
        "disabled": counts.get("disabled", 0),
        "untested": counts.get("untested", 0),
        "ERROR": counts.get("ERROR", 0),
        "real_pass": sum(
            1 for entry in entries
            if entry["mode"] == "normal" and entry["status"] == "pass" and entry["ok"]
        ),
        "intercepted_503_pass": sum(
            1 for entry in entries
            if entry["mode"] != "normal" and entry["status"] == "pass" and entry["ok"]
        ),
        "by_mode": by_mode,
        "screenshots": sum(1 for entry in entries if entry["screenshot"]),
    }


def write_metadata(path, metadata):
    metadata["counts"] = summarize(metadata.get("entries", []))
    path.write_text(json.dumps(metadata, indent=2, sort_keys=True), encoding="utf-8")


def run_role(browser, origin, pattern, output, role, routes, widths, expect,
             metadata, metadata_path, allowed_origins):
    page = browser.pages[0]
    blocked = {}
    origin_guard = make_origin_guard(allowed_origins, blocked)
    browser.route(nonfixture_pattern(allowed_origins), origin_guard)
    subject = ROLE_SUBJECTS[role]
    sign_in(page, origin, subject)
    require_console_origin(page, origin, "sign-in")
    require(
        blocked.get("blocked", 0) == 0,
        f"non-allowed origin request blocked during sign-in ({blocked.get('blocked', 0)})",
    )
    session = api(page, "/me")
    verify_role(session, role, subject)
    expect(page.locator(".rete-portal")).to_be_visible()
    _, state = bootstrap(page)
    shell = read_shell(page, state)
    original = dict(shell["settings"])
    owned_revision = shell["revision"]
    signals = Signals(page, origin)
    failure = None
    try:
        for lang in LANGS:
            for theme in THEMES:
                saved = save_preferences(
                    page, state, {"language": lang, "theme": theme}, owned_revision
                )
                owned_revision = saved["revision"]
                page.goto(origin + "/#/console/devices", wait_until="load")
                page.reload(wait_until="load")
                verify_active(page, expect, lang, theme, role)
                verify_session(page, role, subject)
                for width in widths:
                    page.set_viewport_size({"width": width, "height": HEIGHT})
                    verify_active(page, expect, lang, theme, role)
                    for route_name in routes:
                        for mode in MODES:
                            entry = run_case(
                                page, origin, pattern, role, route_name, width,
                                lang, theme, mode, output, signals, blocked,
                            )
                            metadata["entries"].append(entry)
                    write_metadata(metadata_path, metadata)
    except Exception as error:
        failure = error
    finally:
        restore_error = None
        restore = None
        try:
            restore = restore_preferences(page, original, owned_revision)
        except Exception as error:
            restore_error = scrub(error)
        if restore is not None:
            metadata["restore"] = restore
        else:
            metadata["restore"] = {"ok": False, "error": restore_error}
        if restore_error is not None and failure is None:
            failure = RuntimeError(f"preference restore failed: {restore_error}")
        elif restore_error is not None:
            failure = RuntimeError(f"{scrub(failure)}; preference restore failed: {restore_error}")
        write_metadata(metadata_path, metadata)
    if failure is not None:
        raise failure


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="server.json path")
    parser.add_argument("--output", type=Path, required=True, help="new screenshot directory")
    parser.add_argument(
        "--role", choices=tuple(ROLE_SUBJECTS), default="admin",
        help="admin=u1, viewer=u2, employee=u2 (must already be provisioned)",
    )
    parser.add_argument("--routes", default=",".join(ROUTE_NAMES), help="comma-separated route subset")
    parser.add_argument(
        "--widths", default=",".join(str(width) for width in WIDTHS),
        help="comma-separated viewport widths",
    )
    parser.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    args = parser.parse_args(argv)

    metadata = {
        "tool": "console_routes_matrix",
        "role": args.role,
        "entries": [],
        "status": "running",
        "restore": None,
    }
    metadata_path = None
    try:
        routes = parse_selection(args.routes, set(ROUTE_NAMES), "route")
        width_items = parse_selection(args.widths, {str(width) for width in WIDTHS}, "width")
        widths = [int(width) for width in width_items]
        output = prepare_output(args.output)
        metadata_path = output / "console-routes-matrix.json"
        metadata.update({
            "routes": routes,
            "widths": widths,
            "langs": list(LANGS),
            "themes": list(THEMES),
            "modes": list(MODES),
            "expected_cases": len(routes) * len(widths) * len(LANGS) * len(THEMES) * len(MODES),
        })
        write_metadata(metadata_path, metadata)

        config_path = args.config.resolve(strict=True)
        config = json.loads(config_path.read_text(encoding="utf-8"))
        origin = guard_origin(config["origin"])
        oidc = config.get("oidc")
        require(
            isinstance(oidc, dict) and isinstance(oidc.get("issuer"), str),
            "config oidc.issuer is missing",
        )
        issuer = guard_issuer(oidc["issuer"])
        issuer_origin = f"{urlsplit(issuer).scheme}://{urlsplit(issuer).netloc}"
        provider_path = config_path.with_name("provider.json")
        require(provider_path.is_file(), "adjacent provider.json is missing")
        provider = json.loads(provider_path.read_text(encoding="utf-8"))
        require(
            isinstance(provider, dict)
            and isinstance(provider.get("cert"), str) and provider["cert"].strip(),
            "adjacent provider.json cert is missing",
        )
        provider_issuer = provider.get("issuer")
        if provider_issuer is not None:
            require(
                isinstance(provider_issuer, str) and provider_issuer.rstrip("/") == issuer,
                "provider.json issuer does not match config oidc issuer",
            )
        pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
        pattern = re.compile(r"^" + re.escape(origin) + r"/api/")
        allowed_origins = {origin, issuer_origin}
        from playwright.sync_api import expect, sync_playwright

        with tempfile.TemporaryDirectory(prefix=f"rete-routes-{args.role}-") as profile, \
                sync_playwright() as playwright:
            browser = playwright.chromium.launch_persistent_context(
                profile,
                channel="chrome" if args.chrome else "chromium",
                args=[f"--ignore-certificate-errors-spki-list={pins}"],
                viewport={"width": WIDTHS[-1], "height": HEIGHT},
                reduced_motion="reduce",
            )
            browser.add_init_script(NO_MOTION)
            try:
                run_role(
                    browser, origin, pattern, output, args.role, routes, widths,
                    expect, metadata, metadata_path, allowed_origins,
                )
            finally:
                browser.close()

        entries = metadata["entries"]
        ids = [entry["id"] for entry in entries]
        screenshots = [entry["screenshot"] for entry in entries if entry["screenshot"]]
        metadata["complete"] = (
            len(entries) == metadata["expected_cases"]
            and len(set(ids)) == len(ids)
            and len(set(screenshots)) == len(screenshots)
        )
        counts = summarize(entries)
        write_metadata(metadata_path, metadata)
        if not metadata["complete"] or counts["failed"] or metadata.get("error"):
            raise RuntimeError(
                f"incomplete or failed matrix: entries={len(entries)}/{metadata['expected_cases']} "
                f"failed={counts['failed']}"
            )
        metadata["status"] = "passed"
        write_metadata(metadata_path, metadata)
        print(
            f"PASS console routes matrix role={args.role}: total={counts['total']} "
            f"real_pass={counts['real_pass']} unauthorized={counts['unauthorized']} "
            f"disabled={counts['disabled']} untested={counts['untested']} "
            f"ERROR={counts['ERROR']} "
            f"503_pass={counts['intercepted_503_pass']} metadata={metadata_path}"
        )
        return 0
    except Exception as error:
        metadata["error"] = scrub(error)
        metadata.setdefault("complete", False)
        metadata["status"] = "failed"
        if metadata_path is not None:
            write_metadata(metadata_path, metadata)
        print(f"FAIL console routes matrix role={args.role}: {scrub(error)}")
        failures = [entry for entry in metadata.get("entries", []) if not entry["ok"]]
        for entry in failures[:12]:
            print(f"  {entry['id']}: {entry['status']} ({entry['reason']})")
        if len(failures) > 12:
            print(f"  ... and {len(failures) - 12} more failed cases")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
