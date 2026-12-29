use std::cell::Cell;
use std::fs::{self, DirBuilder, OpenOptions, Permissions};
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use zeroize::Zeroizing;

use super::{append, receipt};
use super::super::busy::{State, submit_with};
use super::super::{Phase, now, take_audited_with};
use crate::totp::owner::Access;
use crate::totp::session::Sessions;

const LOG: &str = "otp-display.log";

pub(super) fn audit_dir(root: &Path) -> PathBuf {
    let dir = root.join("otp-audit");
    DirBuilder::new().mode(0o700).create(&dir).unwrap();
    fs::set_permissions(&dir, Permissions::from_mode(0o700)).unwrap();
    dir
}

fn seed(dir: &Path, bytes: &[u8]) {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(dir.join(LOG))
        .unwrap();
    file.write_all(bytes).unwrap();
}

fn authenticate(sessions: &Arc<Sessions>) -> Access {
    let tick = Instant::now();
    let lifetime = Duration::from_secs(90);
    let attempt = sessions.begin_with_window(tick, lifetime, lifetime).unwrap();
    let grant = sessions.complete_success(&attempt, tick).unwrap();
    Access {
        sessions: Arc::clone(sessions),
        grant: grant.scoped(),
    }
}

pub(super) fn prepare(
    state: &Mutex<State<()>>,
    sessions: &Arc<Sessions>,
    tick: Instant,
    wall: u64,
) -> (u64, Access) {
    let access = authenticate(sessions);
    let token = state
        .lock()
        .unwrap()
        .reserve(false, "example.synthetic".into(), (), access.clone(), now)
        .unwrap();
    let clock = || Some((wall, tick));
    assert!(submit_with(state, token, b"synthetic", clock, |_, _, _| {
        Some(Phase::Ready(Zeroizing::new(*b"987654")))
    }));
    (token, access)
}

#[test]
fn panel_handoff_records_sanitized_receipt_after_old_requests() {
    let root = tempfile::tempdir().unwrap();
    let dir = audit_dir(root.path());
    seed(&dir, b"58 otp-display-request\n");
    let state = Mutex::new(State::new());
    let sessions = Arc::default();
    let tick = Instant::now();
    let (token, _) = prepare(&state, &sessions, tick, 60);
    let mut out = Zeroizing::new([b'x'; 6]);
    let wall = Cell::new(65);
    assert!(take_audited_with(
        &state, token, &mut out, || Some((wall.get(), tick)),
        |seconds| {
            wall.set(66);
            append(&dir, seconds)
        },
        |seconds, confirm| receipt(&dir, seconds, confirm),
    ));
    assert_eq!(&*out, b"987654");
    let expected = b"58 otp-display-request\n65 otp-panel-attempt\n66 otp-panel-receipt\n";
    assert_eq!(fs::read(dir.join(LOG)).unwrap(), expected);
    assert_eq!(fs::metadata(dir.join(LOG)).unwrap().mode() & 0o7777, 0o600);
    assert_eq!(fs::metadata(&dir).unwrap().mode() & 0o7777, 0o700);

    let mut again = Zeroizing::new([b'x'; 6]);
    assert!(!take_audited_with(
        &state,
        token,
        &mut again,
        || Some((66, tick)),
        |_| panic!("second take must not audit"),
        |_, _| panic!("second take must not record a receipt"),
    ));
    assert_eq!(*again, [0; 6]);
    assert_eq!(fs::read(dir.join(LOG)).unwrap(), expected);
}

#[test]
fn panel_handoff_audit_failure_clears_output_and_can_retry() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("otp-audit");
    DirBuilder::new().mode(0o700).create(&dir).unwrap();
    fs::set_permissions(&dir, Permissions::from_mode(0o750)).unwrap();
    let state = Mutex::new(State::new());
    let sessions = Arc::default();
    let tick = Instant::now();
    let (token, _) = prepare(&state, &sessions, tick, 60);
    let mut out = Zeroizing::new([b'x'; 6]);
    assert!(!take_audited_with(&state, token, &mut out, || Some((60, tick)), |s| append(&dir, s), |s, confirm| receipt(&dir, s, confirm)));
    assert_eq!(*out, [0; 6]);
    assert!(!dir.join(LOG).exists());

    fs::set_permissions(&dir, Permissions::from_mode(0o700)).unwrap();
    assert!(take_audited_with(&state, token, &mut out, || Some((60, tick)), |s| append(&dir, s), |s, confirm| receipt(&dir, s, confirm)));
    assert_eq!(&*out, b"987654");
    assert_eq!(fs::read(dir.join(LOG)).unwrap(), b"60 otp-panel-attempt\n60 otp-panel-receipt\n");
}

#[test]
fn panel_handoff_checks_owner_lock_and_time_before_audit() {
    for case in ["owner", "app-lock", "time-none", "time-rollover", "time-rollback"] {
        let root = tempfile::tempdir().unwrap();
        let dir = audit_dir(root.path());
        seed(&dir, b"30 otp-display-request\n");
        let state = Mutex::new(State::new());
        let sessions = Arc::default();
        let tick = Instant::now();
        let (token, access) = prepare(&state, &sessions, tick, 60);
        let mut out = Zeroizing::new([b'x'; 6]);
        let no_audit = |_: u64| -> bool { panic!("handoff recorded after failed check") };
        let no_receipt = |_: u64, _: &mut dyn FnMut() -> bool| -> bool {
            panic!("unauthorized receipt")
        };
        let result = match case {
            "owner" => {
                sessions.invalidate(Instant::now());
                take_audited_with(&state, token, &mut out, || Some((60, tick)), no_audit, no_receipt)
            }
            "app-lock" => {
                access.grant.cancel();
                take_audited_with(&state, token, &mut out, || Some((60, tick)), no_audit, no_receipt)
            }
            "time-none" => take_audited_with(&state, token, &mut out, || None, no_audit, no_receipt),
            "time-rollover" => {
                take_audited_with(&state, token, &mut out, || Some((90, tick)), no_audit, no_receipt)
            }
            _ => take_audited_with(&state, token, &mut out, || Some((59, tick)), no_audit, no_receipt),
        };
        assert!(!result, "{case}");
        assert_eq!(*out, [0; 6], "{case}");
        let log = fs::read(dir.join(LOG)).unwrap();
        assert_eq!(log, b"30 otp-display-request\n", "{case}");
    }
}

#[test]
fn panel_handoff_keeps_exact_record_validation() {
    let root = tempfile::tempdir().unwrap();
    let dir = audit_dir(root.path());
    seed(&dir, b"30 otp-display-request\n60 otp-panel-handoff\n");
    assert!(crate::totp::audit::append(&dir, 61));
    assert_eq!(
        fs::read(dir.join(LOG)).unwrap(),
        b"30 otp-display-request\n60 otp-panel-handoff\n61 otp-display-request\n"
    );

    for bad in [
        &b"60 otp-panel-handoff"[..],
        &b"60otp-panel-handoff\n"[..],
        &b"60  otp-panel-handoff\n"[..],
        &b"60 otp-panel-handoff \n"[..],
        &b"60 OTP-PANEL-HANDOFF\n"[..],
        &b"60 otp-panel-attempt \n"[..],
        &b"60 otp-panel-delivery\n"[..],
        &b"60 otp-panel-receipt \n"[..],
        &b"60 otp-panel-receipt"[..],
        &b"+60 otp-panel-handoff\n"[..],
        &b"60.0 otp-panel-handoff\n"[..],
        &b"18446744073709551616 otp-panel-handoff\n"[..],
        &b"60 otp-display-request\n61 otp-panel-handoff"[..],
    ] {
        let root = tempfile::tempdir().unwrap();
        let dir = audit_dir(root.path());
        seed(&dir, bad);
        assert!(!append(&dir, 59), "accepted {:?}", String::from_utf8_lossy(bad));
        assert_eq!(fs::read(dir.join(LOG)).unwrap().as_slice(), bad);
    }
}
