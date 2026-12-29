use super::*;

#[test]
fn privacy_enable_requires_confirmed_desktop_and_supported_status() {
    assert!(may_request(true, false, Some(PrivacyState::Off), true));
    assert!(!may_request(false, false, Some(PrivacyState::Off), true));
    assert!(!may_request(true, true, Some(PrivacyState::On), true));
    assert!(!may_request(true, false, None, true));
    for state in [
        PrivacyState::NotAllowed,
        PrivacyState::Unavailable,
        PrivacyState::Unknown(99),
    ] {
        assert!(!may_request(true, false, Some(state), true));
        assert!(may_request(true, false, Some(state), false));
    }
    assert!(!may_request(true, true, Some(PrivacyState::On), false));
}

#[test]
fn only_active_or_pending_reports_need_an_off_update() {
    for state in [
        PrivacyState::On,
        PrivacyState::Starting,
        PrivacyState::ScreenOnly,
    ] {
        assert_eq!(reportable(state), state);
        assert!(needs_off(state));
    }
    for state in [
        PrivacyState::Off,
        PrivacyState::Failed,
        PrivacyState::NotAllowed,
        PrivacyState::Unavailable,
    ] {
        assert_eq!(reportable(state), state);
        assert!(!needs_off(state));
    }
    assert_eq!(
        reportable(PrivacyState::Unknown(99)),
        PrivacyState::Unavailable
    );
}
