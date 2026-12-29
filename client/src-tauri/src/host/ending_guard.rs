pub(super) fn may_attempt(enabled: bool, locked: Option<bool>) -> bool {
    enabled && locked == Some(false)
}

pub(super) fn confirmed(locked: Option<bool>) -> bool {
    locked == Some(true)
}
