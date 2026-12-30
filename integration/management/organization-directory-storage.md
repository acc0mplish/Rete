# Local organization directory recovery

Use a dedicated, writable SQLite database for one synthetic organization. Pass a
caller-owned `node:sqlite` `DatabaseSync` connection to `openStoredDirectory`
from `organization/directory-storage/index.mjs`. The caller closes the connection.
Open outside any existing transaction. Use the same organization, ordered
account catalog and LDAP mapping on each open, with a clock returning epoch
milliseconds.

Pass `{ initialize: true }` once on an empty database. Initialization creates
generation zero. Reopen without that flag. Missing, unexpected or corrupt
storage causes an error. A different organization or changed catalog requires
a separate empty database and fresh snapshots. Recover from a trusted copy
only if it satisfies the externally recorded generation floor. Reconcile
provider snapshots before using recovered authority.

Each accepted OIDC or LDAP sync replaces the entire snapshot for its issuer and
increments the durable generation once. Removal, inactive records and reduced
grants survive reopening. The database records a catalog digest, issuer sync
timestamps and active catalog account IDs with permission bit masks. Raw
provider attributes, unknown identities and role names, login tokens, and
credentials are excluded. The snapshot payload is limited to 8 MiB.

The original sync timestamp controls freshness. Age 300,000 ms is valid.
Principals older than that are excluded. Local principals use the database
creation timestamp. Reopening issues fresh principal revisions. Create a new
session authority and use the existing signed-login flow for fresh sessions.
Within a handle, revocation, permission changes and renewal after expiry
invalidate prior principal revisions.

Reads check storage and the handle generation inside a transaction. Successful
opens and reads may advance the durable clock watermark without advancing the
generation. Use a writable connection for recovery. A handle observing a
backwards or invalid clock fails closed. A handle whose generation changed
must be discarded and reopened.

Record accepted generations outside SQLite if rollback detection is required.
Pass the trusted value as `minimumGeneration` when reopening. A snapshot below
that floor is refused. The checksum detects corruption. A party able to
replace the database can also replace the checksum, and a same-generation
restore can roll back clock observations. The generation floor only detects
restores below the recorded generation. This interface is for local synthetic
fixtures.

## Caller-driven provider refresh

Import `createDirectoryRefresh` from
`organization/directory-storage/refresh.mjs`. Pass the open stored directory,
its exact `organizationId`, the same epoch-millisecond `clock`, and an array
of synthetic providers. Each provider supplies a unique `issuer`, a `source`
of `"oidc"` or `"ldap"`, and an async `read(signal)` callback.

```js
const refresh = createDirectoryRefresh({
  directory, organizationId, clock,
  providers: [{ issuer, source: 'oidc', read: readLocalOidcSnapshot }],
  timeoutMs: 5000,
})
try {
  const results = await refresh.tick()
  // Use the result codes in provider order.
} finally {
  refresh.close()
}
```

Each callback returns the existing full sync batch with `organizationId`,
`issuer`, original `at`, and `records` for OIDC or `entries` for LDAP. An empty
batch collection revokes the issuer's existing principals. Refresh rejects
future snapshots and snapshots older than 300,000 ms. The store also checks
the batch and rejects timestamps at or below the persisted issuer timestamp.
An invalid or backwards refresh clock requires a new refresh handle.

Call `tick()` again when needed. Each provider is due immediately on the first
call and at least 60,000 ms after its last attempt starts, including failed
attempts. Providers run independently. Results are frozen and contain only
`"applied"` for a committed batch, `"unavailable"` for a failed attempt or
clock check, or `"deferred"` for an active, cooling-down, or closed provider.
Provider errors leave the previous snapshot subject to its original expiry.

The timeout bounds asynchronous waiting and signals cancellation. A callback
that ignores cancellation may continue, but its late result is discarded.
Synchronous callback work must yield for timers to run. Call `close()` before
closing the SQLite connection. It aborts in-flight reads and later ticks
return all `"deferred"`. The caller owns scheduling and the database. Use
only local synthetic data.
