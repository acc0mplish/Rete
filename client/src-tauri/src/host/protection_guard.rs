use rete_proto::session::PrivacyState;

pub(super) fn may_request(
    confirmed: bool,
    view_only: bool,
    state: Option<PrivacyState>,
    on: bool,
) -> bool {
    confirmed
        && !view_only
        && state.is_some_and(|state| {
            !on || !matches!(
                reportable(state),
                PrivacyState::Unavailable | PrivacyState::NotAllowed
            )
        })
}

pub(super) fn reportable(state: PrivacyState) -> PrivacyState {
    match state {
        PrivacyState::Unknown(_) => PrivacyState::Unavailable,
        known => known,
    }
}

pub(super) fn needs_off(state: PrivacyState) -> bool {
    matches!(
        state,
        PrivacyState::Starting | PrivacyState::On | PrivacyState::ScreenOnly
    )
}

#[cfg(test)]
#[path = "protection_guard_tests.rs"]
mod tests;
