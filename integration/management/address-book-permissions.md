# Address book writes

`createAddressBookAccess` opens a local synthetic address book on a caller-owned
`DatabaseSync` connection. Seed once with `initial`. Reopen the same database
without a seed. Supply the existing member map, scope resolver, current team
index provider, nondecreasing authority clock, and authoritative retention
lookup. The trusted adapter can use `transact` to update current snapshot
authority. Keep epoch, revocations and receipts together on restart. Advance
the epoch when restoring without complete revocation history. Advance member
scope revisions and device scope epochs on authority changes, including moves
back to the original scope.

`change(principal, request)` takes `action`, UUIDv4 `operationId`, the complete
projection target, `scopeRevision`, and expected `editVersion`. An `edit`
adds `alias` and requires a current projected edit grant. An admin `grant`
or a delegated `reshare` adds `teamId`, `recipientId`, `recipientRevision`,
`rights`, and exclusive `expiresAt`. A reshare also names its exact
`parentId`. Its selected chain must authorize all requested rights, and an
ancestor recipient matching the current issuer makes the chain ineligible.
A `revoke` names `grantId`. An in-scope admin or the current issuing
principal can revoke it. Revocation tombstones invalidate descendants on
the next projection. The existing retention adapter shares this store and
its audit ledger.

The current row and live authority determine permission before stale target,
scope, version or receipt conflicts are reported. Missing and unauthorized
targets both return 404, including same-site devices on another relay.
After a move clears team assignments, an admin still authorized for both
sites can identify an exact replay of their own grant for that binding and
generation. It returns 409 without disclosing the receipt or restoring rights.

Each successful write returns a new `editVersion`, with `grantId` for grant,
reshare, and revoke. Exact retries by the same actor return the original
receipt while its current authorization and target remain valid. Treat the
returned version as the version from that operation. Read again for the
latest version. An inactive or expired issued grant cannot replay as
success. The SQLite write lock serializes writers, and stale versions fail
before applying a second change. Snapshot, audit, and receipt commit together.

From the repository root with Node supporting `node:sqlite`:

```sh
node --test integration/management/address-book-{access,delegation,projection,retention,move}.test.mjs
```
