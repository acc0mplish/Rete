# PRD-496 synthetic organization audit reconciliation

Enable the existing synthetic audit flag on an isolated registry. Use a
separate SQLite file controlled by the verifier for checkpoint and expiry
evidence. Keep both files across reopen. The registry default and the version
1 export shape remain in effect.

Reconcile device records by organization, device and generation. Compare
connection/session start and end (0 and 1), file/port summaries (8,
distinguished by module), and security events such as unconfirmed handshake
(9). Use receipt time for the half-open query window. Device exports expose
sequence, receipt time, event time, event, module and reason. The numeric
summary tuple, peer and session tokens, and chain hashes stay in the audit
storage path. Raw input, accounts, filenames, destinations and ports have no
fields in the export. Admin share/revoke changes use the existing separately
validated ledger projection, scoped by site, team and grant as well as device
and generation. Their attribution is limited to the existing relative label.

Create the local verifier with `createAuditLifecycle(ledger, collector)`.
Call `record(scope)` to witness the committed tip, then `expire(scope, { days })`
to expire covered records using collector receipt time. Call `verify(scope)`
to read the witnessed checkpoint, confirmed deletion boundary and cumulative
expired count. Verification binds the surviving rows and receipt times to
independent evidence. It rejects unwitnessed tips, collector-only anchors and
unfinished expiry confirmation. The boundary proves which prefix the verifier
confirmed for deletion. The existing ledger does not preserve historical
policy values or the receipt times of individually expired rows.

Replays use the original synthetic chain. Exact resends that reach the
confirmed boundary can be acknowledged without reinserting expired rows.
Exports recheck current permissions and source before releasing a payload and
require a committed receipt. Device-only registry access and grant-scoped
operator access use their existing entry points. Verifier evidence is local
and does not change the HTTP or UI contract.
