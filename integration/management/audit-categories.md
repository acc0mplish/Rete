# PRD-595 audit categories

The device detail preview applies the category and the existing exact event, module and reason filters together. Category uses only the allowlisted preview fields.

| Category | Device preview row |
| --- | --- |
| Session | Event 0 or 1 |
| File usage summary | Event 8 with `files.manager` |
| Port usage summary | Event 8 with `net.port-forward` |
| Security warnings | Module denial (2), break-glass (6), branding entitlement failure (7, `ui.branding`, reason 6 or 7), or unconfirmed handshake (9) |

Other rows are available through the all-categories option and existing exact filters. The JSON download covers the entire approved preview. The team-book audit remains a separate administrator view. Apply its current-generation and action filters to compare explicit share and revoke records for the selected installation.

From the repository root, with existing local dependencies and Playwright Chrome support:

```sh
(cd client && node --test tests/management/audit-record-filter.test.ts)
PYTHONDONTWRITEBYTECODE=1 python3 client/tests/browser/check_audit_row_search.py
```

The offline Chrome scenario covers both panels at 320px on the same synthetic device. It checks exact categories, full download, share and revoke action filtering, mixed-generation rejection, privacy-field rejection, a registration change and a 403 that retires both views.

For the HTTPS/OIDC and mTLS acceptance, use an unused private fixture path and the built management console. The launcher owns the three loopback listeners. The existing dependencies must already be installed.

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate && (
  TEST_DIR=/tmp/rete-prd-595-fixture
  python3 integration/management/tests/setup.py "$TEST_DIR" &&
    (cd client && node management/build.mjs "$TEST_DIR/ui") &&
    python3 integration/management/tests/acceptance/device_audit.py --config "$TEST_DIR/server.json" --chrome
)
```

This scenario seeds real local registry share and revoke events and mTLS audit records for organization `a`, device `pc1`, generation 1. It verifies action and generation binding in the UI and request, viewer denial, and the unchanged full download with a category selected.
