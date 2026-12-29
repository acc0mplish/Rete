use super::{Duration, Instant, Sessions, MAX_LIFETIME};

const LIFETIME: Duration = Duration::from_secs(10);
const TICK: Duration = Duration::from_secs(1);

#[test]
fn pending_and_granted_have_separate_expiry_boundaries() {
    let now = Instant::now();
    let sessions = Sessions::default();
    let expired = sessions.begin(now, LIFETIME).unwrap();
    let expiry = now + LIFETIME;
    assert!(sessions.complete_success(&expired, expiry).is_none());

    let attempt = sessions.begin(expiry, LIFETIME).unwrap();
    let approved_at = expiry + TICK;
    let grant = sessions.complete_success(&attempt, approved_at).unwrap();
    assert!(sessions.complete_success(&attempt, approved_at).is_none());
    let grant_expiry = approved_at + LIFETIME;
    assert!(sessions.current(&grant, grant_expiry - TICK));
    assert!(!sessions.current(&grant, grant_expiry));
    assert!(!sessions.current(&grant, grant_expiry - TICK));
}

#[test]
fn newer_attempt_revokes_previous_attempt_and_grant() {
    let sessions = Sessions::default();
    let now = Instant::now();
    let old_attempt = sessions.begin(now, LIFETIME).unwrap();
    let first = sessions.begin(now, LIFETIME).unwrap();
    assert!(sessions.complete_success(&old_attempt, now).is_none());
    let prior = sessions.complete_success(&first, now).unwrap();

    let second = sessions.begin(now, LIFETIME).unwrap();
    assert!(!sessions.current(&prior, now));
    assert!(sessions.complete_success(&first, now).is_none());
    let grant = sessions.complete_success(&second, now).unwrap();
    assert!(sessions.current(&grant, now));
    assert!(!sessions.current(&prior, now));
}

#[test]
fn another_issuer_cannot_complete_attempt_or_use_grant() {
    let issuer = Sessions::default();
    let other = Sessions::default();
    let now = Instant::now();
    let attempt = issuer.begin(now, LIFETIME).unwrap();
    let other_attempt = other.begin(now, LIFETIME).unwrap();
    assert!(other.complete_success(&attempt, now).is_none());

    let grant = issuer.complete_success(&attempt, now).unwrap();
    let other_grant = other.complete_success(&other_attempt, now).unwrap();
    assert!(!other.current(&grant, now));
    assert!(!issuer.current(&other_grant, now));
    assert!(issuer.current(&grant, now));
    assert!(other.current(&other_grant, now));
}

#[test]
fn invalidation_revokes_both_phases() {
    let sessions = Sessions::default();
    let now = Instant::now();
    let pending = sessions.begin(now, LIFETIME).unwrap();
    sessions.invalidate(now);
    assert!(sessions.complete_success(&pending, now).is_none());

    let attempt = sessions.begin(now, LIFETIME).unwrap();
    let grant = sessions.complete_success(&attempt, now).unwrap();
    sessions.invalidate(now);
    assert!(!sessions.current(&grant, now));
}

#[test]
fn rollback_revokes_state_and_preserves_time_floor() {
    let sessions = Sessions::default();
    let earlier = Instant::now();
    let now = earlier + TICK;
    let attempt = sessions.begin(now, LIFETIME).unwrap();
    assert!(sessions.complete_success(&attempt, earlier).is_none());
    assert!(sessions.complete_success(&attempt, now).is_none());
    assert!(sessions.begin(earlier, LIFETIME).is_none());

    let attempt = sessions.begin(now, LIFETIME).unwrap();
    let grant = sessions.complete_success(&attempt, now).unwrap();
    assert!(sessions.current(&grant, now + TICK));
    assert!(!sessions.current(&grant, now));
    assert!(!sessions.current(&grant, now + TICK));
}

#[test]
fn lifetime_must_be_positive_and_at_most_one_day() {
    let sessions = Sessions::default();
    let now = Instant::now();
    let attempt = sessions.begin(now, MAX_LIFETIME).unwrap();
    let grant = sessions.complete_success(&attempt, now).unwrap();
    assert!(sessions.current(&grant, now + MAX_LIFETIME - TICK));
    assert!(!sessions.current(&grant, now + MAX_LIFETIME));

    let now = now + MAX_LIFETIME;
    let attempt = sessions.begin(now, LIFETIME).unwrap();
    let grant = sessions.complete_success(&attempt, now).unwrap();
    assert!(sessions.begin(now, Duration::ZERO).is_none());
    assert!(!sessions.current(&grant, now));
    assert!(sessions.begin(now, MAX_LIFETIME + TICK).is_none());
}
