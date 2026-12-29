use super::super::{busy::State, take_audited_with};
use super::tests::{audit_dir, prepare};
use super::{append, receipt};
use std::cell::Cell;
use std::fs;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::sync::{Arc, Mutex};
use std::time::Instant;

const ATTEMPT: &[u8] = b"89 otp-panel-attempt\n";

#[test]
fn interrupted_before_receipt_authorization_leaves_only_attempt() {
    const CHILD: &str = "RETE_TEST_OTP_INTERRUPT_DIR";
    if let Some(path) = std::env::var_os(CHILD) {
        let dir = audit_dir(std::path::Path::new(&path));
        assert!(append(&dir, 89));
        receipt(&dir, 89, &mut || std::process::exit(73));
        panic!("authorization callback was skipped");
    }
    let root = tempfile::tempdir().unwrap();
    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .arg("interrupted_before_receipt_authorization_leaves_only_attempt")
        .env(CHILD, root.path())
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(73));
    let dir = root.path().join("otp-audit");
    let log = dir.join("otp-display.log");
    assert_eq!(fs::read(&log).unwrap(), ATTEMPT);
    assert!(append(&dir, 89));
    assert_eq!(fs::read(log).unwrap(), ATTEMPT.repeat(2));
}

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
                    _ => return false,
                }
                true
            },
            |_, _| panic!("receipt after rejected attempt"),
        );
        assert!(!delivered, "{case}");
        assert_eq!(out, [0; 6], "{case}");
        assert_eq!(fs::read(dir.join("otp-display.log")).unwrap(), ATTEMPT);
    }
}

#[test]
fn receipt_rolls_back_when_final_authority_check_fails() {
    for case in ["rollover", "revoke", "cancel"] {
        let root = tempfile::tempdir().unwrap();
        let dir = audit_dir(root.path());
        let state = Mutex::new(State::new());
        let sessions = Arc::default();
        let tick = Instant::now();
        let wall = Cell::new(89);
        let (token, access) = prepare(&state, &sessions, tick, 89);
        let mut out = [b'x'; 6];
        let mut checks = 0;
        assert!(!take_audited_with(
            &state, token, &mut out, || Some((wall.get(), tick)),
            |seconds| append(&dir, seconds),
            |seconds, confirm| receipt(&dir, seconds, &mut || {
                checks += 1;
                if checks == 1 {
                    assert_eq!(fs::read(dir.join("otp-display.log")).unwrap(), ATTEMPT);
                    return confirm();
                }
                assert_eq!(fs::read(dir.join("otp-display.log")).unwrap(),
                    b"89 otp-panel-attempt\n89 otp-panel-receipt\n");
                match case {
                    "rollover" => wall.set(90),
                    "revoke" => sessions.invalidate(Instant::now()),
                    _ => access.grant.cancel(),
                }
                confirm()
            }),
        ), "{case}");
        assert_eq!(checks, 2);
        assert_eq!(out, [0; 6], "{case}");
        assert_eq!(fs::read(dir.join("otp-display.log")).unwrap(), ATTEMPT);
    }
}

#[test]
fn full_receipt_ledger_suppresses_output_and_preserves_attempt() {
    let root = tempfile::tempdir().unwrap();
    let dir = audit_dir(root.path());
    let state = Mutex::new(State::new());
    let tick = Instant::now();
    let (token, _) = prepare(&state, &Arc::default(), tick, 89);
    let mut out = [b'x'; 6];
    let path = dir.join("otp-display.log");
    let prefix = ATTEMPT.repeat((1024 * 1024) / ATTEMPT.len() - 1);
    fs::OpenOptions::new().write(true).create_new(true).mode(0o600)
        .open(&path).unwrap().write_all(&prefix).unwrap();
    assert!(!take_audited_with(
        &state, token, &mut out, || Some((89, tick)),
        |seconds| append(&dir, seconds),
        |seconds, confirm| receipt(&dir, seconds, confirm),
    ));
    assert_eq!(out, [0; 6]);
    assert_eq!(fs::read(path).unwrap(), [prefix.as_slice(), ATTEMPT].concat());
}
