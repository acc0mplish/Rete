# Synthetic rollout admission

Internal callers use `createRolloutReview({ db, organizationId, getAccess }).executeSynthetic({ parentOperationId, operationId, snapshotHash })`.
Pass the retained operation ID for the initial attempt or a confirmed retry operation ID for the retry.
The server owns the synchronous `getAccess` resolver. It resolves the original actor against current
authenticated membership and site grants on every call. The execution input carries no authority or target list.

SQLite fences the batch with `BEGIN IMMEDIATE`. The worker validates the retained snapshot and retry
evidence, then resolves current authority, active registration, assignment and installation lifecycle for
each retained or selected target immediately before inserting its decision. The `simulated` row is the
entire synthetic effect. No transport, report watch, lease or receipt is created by admission.

The operation ID and target ID identify one durable decision. Duplicate execution keeps that decision
after reopen or permission changes. A new confirmed retry has its own decision for each selected target.
A paused installation records `device-paused` from the installation lifecycle journal. A revoked actor
records `role-revoked`. Both outcomes remain distinct from report evidence and retry eligibility.
Scoped review exposes decisions through its admission history to the current original admin only,
for targets whose retained registration and assignment still match, up to the requested result time.
