# M3 policy exception eligibility review

PRD-630 adds a local Rust review surface for explicit expired organization
denies on non-risky modules. The review reads verified bundles from the current
policy store and requires the existing evaluator to return `policy_denied`.
Existing decisions, constraints, immediate termination, and policy storage
remain under the existing enforcement path.

The trusted local caller supplies the current pin, verified active
registration, registration generation, evaluation inputs, and an observed
revocation sync. It must omit revoked or inactive registrations and advance
the generation on every registration, including reuse of the same proof.
Request-specific OS administrator confirmation, nonblank reason, and successful
audit recording are required before creating a review record.

An expired explicit module or tag deny can qualify only after the bundle's
expiry instant. Any current unexpired stored policy, including a pending
update, blocks eligibility. Missing, future, stale, or regressed revocation
evidence fails closed. The current device, issuer, organization and audiences
must match the trust inputs. Local denies, peer restrictions, fixed settings,
and other composed target restrictions are outside this review's scope.

The record is in memory and bound to the registration, pin, target, peer,
evaluation phase, and policy state. It expires at the 24-hour boundary.
Rechecking consumes the record on failure. Cancellation drops the record.
New accepted policy or re-registration invalidates it on the next review check.
The record conveys review eligibility only.

## Remaining M3 gate work

Integrate and verify the OS administrator confirmation and request-bound
audit write at the trusted adapter boundary. Wire live registration and
revocation lifecycle data, policy distribution, and organization audit
collection. Full M3 composition and break-glass enforcement remain separate
work. M3 acceptance still requires policy composition, immediate deny, and
stale TTL verification. This slice does not change gate status.
