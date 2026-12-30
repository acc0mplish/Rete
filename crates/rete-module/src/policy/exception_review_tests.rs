use super::{RevocationInput, current_revocation_sync};
use crate::policy::REVOCATION_MAX_STALE_SECS;

#[test]
fn exception_review_requires_observed_revocation_sync_within_existing_age_limit() {
    let now = REVOCATION_MAX_STALE_SECS + 1;
    for (synced_at, expected) in [
        (None, None),
        (Some(now + 1), None),
        (Some(0), None),
        (Some(1), Some(1)),
        (Some(now), Some(now)),
    ] {
        let revocation = RevocationInput {
            synced_at,
            ..RevocationInput::default()
        };
        assert_eq!(current_revocation_sync(&revocation, now), expected);
    }
}
