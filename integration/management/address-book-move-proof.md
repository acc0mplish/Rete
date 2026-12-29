# Address book move confirmation

Configure `readMoveDestination` when creating `createAddressBookAccess` or
`createAddressBookRetention`. This synchronous, trusted reader runs inside the
address book transaction for both preview and commit. It receives a frozen
`{ organizationId, authorityEpoch, source, destination }`. The source contains
the current relay, code, registration binding and generation, site, group,
scope epoch and edit version. The destination contains the requested site and
group. An ungrouped destination uses explicit `groupId: null`.

The reader independently resolves the current source and destination from
authoritative membership and policy state. On success it returns the resolved
tuple plus `version`, `allowed: true`, `sourcePolicy` and `destinationPolicy`.
Policy references are display-safe strings. The version is a 64-character
lowercase hexadecimal revision that must change on any relevant authority or
policy change, including changing a destination away and back. Return no proof
when either endpoint cannot be verified. The reader must use authority state
consistent with the transaction and reads must have no side effects. A caller
must never build this proof by echoing a request. This local implementation
supplies the injection point. It does not configure a live authority.

Call `previewMove(principal, { target, editVersion, scopeRevision, destination })`.
It returns the confirmed destination, before/after policy references, the numbers
of grant records and device team associations to retire, shortcut invalidation,
and a preview token. Counts describe records affected by the move, including
grant records already unusable. No grants are created. Retention continues to
use the original enrollment deadline.

Call `change(principal, { action: 'move', target, editVersion, scopeRevision,
destination, previewToken })` on the same retention instance. The token is
bound to the actor, current row and authority tuple, proof revision, policy
references and affected record identities. A new instance, including after
restart, requires a fresh preview. Commit reads fresh proof and checks live
administrator scope over both endpoints before changing the row. A missing
proof or inaccessible endpoint is unavailable. A mismatched confirmation is
stale. No preview data is stored in SQLite.

The move commits scope and edit version changes, removes prior device team
associations, revokes prior grants, and appends scoped history in one
transaction. The edit version also invalidates existing team-book shortcuts.
Legacy databases keep their existing format and history. Without an authority
reader, move preview and commit fail closed while other retention operations
remain available.
