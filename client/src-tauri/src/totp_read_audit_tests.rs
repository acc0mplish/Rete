use std::cell::Cell;
use std::fs::{self, DirBuilder, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::Path;

use super::super::audited_display;
use super::read_with;

const PROFILE: [u8; 16] = [1; 16];
const RFC_SECRET: &[u8; 20] = b"12345678901234567890";
const LOG: &str = "otp-display.log";
const RECORD: &[u8] = b"58 otp-display-request\n";

fn read_at(dir: &Path, times: [u64; 4], consume: impl FnOnce(&[u8; 6]) -> bool) -> (bool, usize) {
    let policy = Some("allow");
    let clock_reads = Cell::new(0);
    let clock = || {
        let index = clock_reads.get();
        clock_reads.set(index + 1);
        Some(*times.get(index).expect("unexpected clock call"))
    };
    let result = read_with(
        &PROFILE,
        policy,
        || true,
        |profile, buffer| {
            assert_eq!(profile, &PROFILE);
            buffer[..RFC_SECRET.len()].copy_from_slice(RFC_SECRET);
            RFC_SECRET.len() as i32
        },
        |secret, unlocked| audited_display(dir, secret, policy, unlocked, &clock),
        &clock,
        consume,
    );
    (result, clock_reads.get())
}

#[test]
fn consumes_only_after_private_audit_record_exists() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path().join("audit");
    let log = dir.join(LOG);

    // Outer start, audit timestamp, display clock, outer final clock.
    let outcome = read_at(&dir, [58, 58, 59, 59], |code| {
        assert_eq!(fs::metadata(&log).unwrap().mode() & 0o7777, 0o600);
        assert_eq!(fs::read(&log).unwrap(), RECORD);
        assert_eq!(code, b"287082");
        true
    });

    assert_eq!(outcome, (true, 4));
    assert_eq!(fs::read(log).unwrap(), RECORD);
}

#[test]
fn append_failure_blocks_consumption() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path().join("audit");
    DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let log = dir.join(LOG);
    let incomplete = b"30 otp-display-request";
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&log)
        .unwrap()
        .write_all(incomplete)
        .unwrap();

    let outcome = read_at(&dir, [58, 58, 59, 59], |_| {
        panic!("consumed after failed audit append");
    });

    assert_eq!(outcome, (false, 2));
    assert_eq!(fs::read(log).unwrap(), incomplete);
}

#[test]
fn final_read_clock_rollover_blocks_consumption_after_audit() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path().join("audit");

    let outcome = read_at(&dir, [58, 58, 59, 60], |_| {
        panic!("consumed after final clock rollover");
    });

    assert_eq!(outcome, (false, 4));
    assert_eq!(fs::read(dir.join(LOG)).unwrap(), RECORD);
}
