# Organization login epochs and handoff revocation

PRD-482 adds synthetic login epochs to organization control in the web binary's
unit tests. The personal console identity loader and default mode are unchanged,
and no production authentication, key issuance, or session activation is
involved.

- A login epoch belongs to one registered controller and its authorized actor
  (organization, issuer, subject, and controller name). Starting a new login
  rotates that controller's epoch and discards all earlier tabs, pending
  handoffs, and live sessions for that controller only.
- Tabs opened through a stale epoch or superseded revision cannot expose the
  controller identity, issue handoffs, redeem grants, or retain live sessions.
  One-time handoffs stay bound to their tab revision and cannot be reused after
  re-login.
- Logout matches a current tab's epoch. A stale tab or stale logout notification
  is a no-op, so switching a browser tab to another account does not terminate
  the replacement account. Matching logout closes every tab, pending handoff,
  and live session of that epoch without affecting other controllers or actors.
- Role revocation also removes the actor's controller registrations, epoch
  state, tabs, pending handoffs, and live sessions across that actor's
  controllers. Other organizations, issuers, subjects, and controllers remain
  active.
- Default personal connections in the same browser stay independent of
  organization epochs; no automatic link is created.

The synthetic harness uses the existing `OrganizationAuthority`,
`session_grants`, and `session_registry` in-memory model. Tests supply
monotonic time, use bounded Tokio channels, and never touch an external service
or network.
