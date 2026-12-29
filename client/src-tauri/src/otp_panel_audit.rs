use std::path::Path;

pub(super) fn append(dir: &Path, seconds: u64) -> bool {
    crate::totp::audit::append_panel_attempt(dir, seconds)
}

pub(super) fn record_attempt(seconds: u64) -> bool {
    crate::totp::audit::managed_dir().is_some_and(|dir| append(&dir, seconds))
}

#[cfg(test)]
#[path = "otp_panel_audit_tests.rs"]
mod tests;

#[cfg(test)]
mod interrupted {
    use super::{append, tests::*};
    use super::super::{busy::State, take_audited_with};
    use std::{cell::Cell, fs, sync::{Arc, Mutex}, time::Instant};

    #[test]
    fn no_receipt_if_attempt_outlives_window_or_authority_or_fails() {
        for case in ["rollover", "revoke", "cancel", "journal"] {
            let root = tempfile::tempdir().unwrap();
            let dir = audit_dir(root.path());
            let state = Mutex::new(State::new());
            let sessions = Arc::default();
            let tick = Instant::now();
            let wall = Cell::new(89);
            let (token, access) = prepare(&state, &sessions, tick, 89);
            let mut out = [b'x'; 6];
            let delivered = take_audited_with(
                &state, token, &mut out, || Some((wall.get(), tick)),
                |seconds| {
                    assert_eq!(seconds, 89);
                    assert!(append(&dir, seconds));
                    match case {
                        "rollover" => wall.set(90),
                        "revoke" => { sessions.invalidate(Instant::now()); }
                        "cancel" => { access.grant.cancel(); }
                        _ => return false, // Journal failed after writing the attempt.
                    }
                    true
                },
            );
            assert!(!delivered, "{case}");
            assert_eq!(out, [0; 6], "{case}");
            assert_eq!(fs::read(dir.join("otp-display.log")).unwrap(), b"89 otp-panel-attempt\n");
        }
    }
}
