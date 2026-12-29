# PRD-577 web guest action grade

The existing viewer registry provides view-only access. The synthetic grade classifier
checks requests for additional action kinds. Its sole allow outcome is for
`basic-indicator` with current signed host approval. Device, file and shell always
deny. Unknown kinds also deny.

The host adapter supplies a stable frozen `{ reader, tab, authority }` binding
through `trustedBinding(viewer)` and registers it with `join(binding)`. The reader
comes from the existing local room registry. Tab and authority are private,
instance-local object handles. Return the identical binding only while all three
are current. Retire the binding on logout, tab replacement or member change.
Rejoin with a fresh reader. Host code uses the existing proposal and signature
contract, then calls `approve(membership, token)`.

`request(tab, membership, authority, kind)` returns an immutable receipt with action,
decision and reason. Current ownership and expiry come from one `canControl`
evaluation. Expiry and loss of ownership yield `approval-required` for a current
binding. Invalidated bindings deny. The latest 32 receipts contain only the
normalized action kind, decision and reason.

`GuestSurfaceGrade` displays KO/EN receipt reasons and default view-only access
with KLIC tokens. The offline browser fixture supplies representative receipts.
The Node cases exercise the actual signed registry path with synthetic viewers.

## Local verification commands

Run from the repository root. The revoke suite imports the grade suite and runs
both sets of registry cases. The Chrome fixture needs existing client dependencies,
Python Playwright and Chrome.

```sh
node --test integration/management/guest-control-revoke.test.mjs client/tests/guest-actions.test.ts
source /Users/yong/DEV/Rete/.local/rete-forge/activate && python3 client/tests/browser/check_guest_grade.py
```
