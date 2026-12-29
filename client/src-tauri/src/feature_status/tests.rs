use super::{print_if_requested, write_snapshot};
use std::cell::Cell;
use std::ffi::OsString;
use std::io::{self, Write};

const FLAG: &str = "--print-feature-status";
const MAX_GENERATION: &str = "9007199254740991";

#[derive(Default)]
struct Output {
    bytes: Vec<u8>,
    flushes: usize,
    fail_write: bool,
    fail_flush: bool,
}

impl Write for Output {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.fail_write {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        self.bytes.write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.flushes += 1;
        if self.fail_flush {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        Ok(())
    }
}

fn unexpected_probe() -> Option<(bool, bool)> {
    panic!("unexpected permissions probe")
}

fn args<'a>(values: &'a [&'a str]) -> impl Iterator<Item = OsString> + 'a {
    values.iter().copied().map(OsString::from)
}

fn assert_no_output(output: &Output) {
    assert!(output.bytes.is_empty());
    assert_eq!(output.flushes, 0);
}

fn assert_snapshot(output: &Output, id: &str, generation: u64, profile: &str, status: &str) {
    assert_eq!(output.flushes, 1);
    assert_eq!(output.bytes.last(), Some(&b'\n'));
    assert_eq!(
        output.bytes.iter().filter(|&&byte| byte == b'\n').count(),
        1
    );
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&output.bytes).unwrap(),
        serde_json::json!({
            "schemaVersion": 1,
            "id": id,
            "generation": generation,
            "os": "macos",
            "version": env!("CARGO_PKG_VERSION"),
            "features": {
                "profile": profile,
                "modules": { "core.host": status }
            }
        })
    );
}

#[test]
fn unrelated_requests_leave_probe_and_output_untouched() {
    for values in [
        &[][..],
        &["--print-desktop-build"][..],
        &["--print-desktop-build", FLAG][..],
        &["other", FLAG, "device", "1"][..],
        &["--print-feature-status-extra"][..],
    ] {
        let mut output = Output::default();
        assert!(!print_if_requested(args(values), unexpected_probe, &mut output).unwrap());
        assert_no_output(&output);
    }
}

#[test]
fn malformed_requests_fail_without_probing_or_writing() {
    let long_id = "a".repeat(65);
    let mut output = Output::default();
    let fixed_error = print_if_requested(args(&[FLAG]), unexpected_probe, &mut output).unwrap_err();
    assert_eq!(fixed_error.kind(), io::ErrorKind::InvalidInput);
    assert_no_output(&output);
    for values in [
        &[FLAG, "device"][..],
        &[FLAG, "device", "1", "extra"][..],
        &["--print-feature-status="][..],
        &["--print-feature-status=device", "1"][..],
        &[FLAG, "", "1"][..],
        &[FLAG, &long_id, "1"][..],
        &[FLAG, "a.b", "1"][..],
        &[FLAG, "a/b", "1"][..],
        &[FLAG, "a b", "1"][..],
        &[FLAG, "장치", "1"][..],
        &[FLAG, "device", ""][..],
        &[FLAG, "device", "0"][..],
        &[FLAG, "device", "01"][..],
        &[FLAG, "device", "+1"][..],
        &[FLAG, "device", "-1"][..],
        &[FLAG, "device", " 1"][..],
        &[FLAG, "device", "1 "][..],
        &[FLAG, "device", "1.0"][..],
        &[FLAG, "device", "1e0"][..],
        &[FLAG, "device", "１"][..],
        &[FLAG, "device", "9007199254740992"][..],
        &[FLAG, "device", "18446744073709551616"][..],
    ] {
        let error = print_if_requested(args(values), unexpected_probe, &mut output).unwrap_err();
        assert_eq!(error.kind(), fixed_error.kind(), "{values:?}");
        assert_eq!(error.to_string(), fixed_error.to_string(), "{values:?}");
        assert_no_output(&output);
    }
}

#[cfg(unix)]
#[test]
fn non_utf8_reserved_flag_suffix_id_and_generation_fail_without_side_effects() {
    use std::os::unix::ffi::OsStringExt;

    for (position, bytes) in [
        (0, b"--print-feature-status=\xff".to_vec()),
        (1, vec![0xff]),
        (2, vec![0xff]),
    ] {
        let mut values = [FLAG, "device", "1"].map(OsString::from);
        values[position] = OsString::from_vec(bytes);
        let mut output = Output::default();
        let error =
            print_if_requested(values.into_iter(), unexpected_probe, &mut output).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        assert_no_output(&output);
    }
}

#[test]
fn valid_cli_boundaries_follow_the_build_profile_and_os() {
    let longest_id = format!("Aa0_-{}", "z".repeat(59));
    for (id, generation) in [("a", "1"), (longest_id.as_str(), MAX_GENERATION)] {
        let mut output = Output::default();
        let calls = Cell::new(0);
        let result = print_if_requested(
            args(&[FLAG, id, generation]),
            || {
                calls.set(calls.get() + 1);
                Some((true, true))
            },
            &mut output,
        );
        if !cfg!(target_os = "macos") || cfg!(feature = "profile-agent") {
            assert_eq!(result.unwrap_err().kind(), io::ErrorKind::Unsupported);
            assert_eq!(calls.get(), 0);
            assert_no_output(&output);
        } else {
            assert!(result.unwrap());
            let (profile, status) = if cfg!(feature = "profile-controller") {
                assert_eq!(calls.get(), 0);
                ("controller", "not-applicable")
            } else {
                assert_eq!(calls.get(), 1);
                ("full", "available")
            };
            assert_snapshot(&output, id, generation.parse().unwrap(), profile, status);
        }
    }
}

#[test]
fn macos_full_probes_once_for_each_permissions_combination() {
    for (screen, input, status) in [
        (true, true, "available"),
        (true, false, "permission-required"),
        (false, true, "permission-required"),
        (false, false, "permission-required"),
    ] {
        let calls = Cell::new(0);
        let mut output = Output::default();
        write_snapshot(&mut output, "device", 1, "macos", "full", || {
            calls.set(calls.get() + 1);
            Some((screen, input))
        })
        .unwrap();
        assert_eq!(calls.get(), 1);
        assert_snapshot(&output, "device", 1, "full", status);
    }
}

#[test]
fn macos_controller_writes_snapshot_without_probing() {
    let mut output = Output::default();
    write_snapshot(
        &mut output,
        "device",
        1,
        "macos",
        "controller",
        unexpected_probe,
    )
    .unwrap();
    assert_snapshot(&output, "device", 1, "controller", "not-applicable");
}

#[test]
fn unsupported_os_and_profiles_fail_without_probing_or_writing() {
    for (os, profile) in [
        ("macos", "agent"),
        ("windows", "full"),
        ("windows", "controller"),
        ("linux", "full"),
        ("linux", "controller"),
    ] {
        let mut output = Output::default();
        assert!(
            write_snapshot(&mut output, "device", 1, os, profile, unexpected_probe).is_err(),
            "{os}/{profile}"
        );
        assert_no_output(&output);
    }
}

#[test]
fn unavailable_probe_result_fails_before_output() {
    let calls = Cell::new(0);
    let mut output = Output::default();
    assert!(
        write_snapshot(&mut output, "device", 1, "macos", "full", || {
            calls.set(calls.get() + 1);
            None
        })
        .is_err()
    );
    assert_eq!(calls.get(), 1);
    assert_no_output(&output);
}

#[test]
fn writer_errors_are_reported_at_write_and_flush() {
    let mut write_failure = Output {
        fail_write: true,
        ..Output::default()
    };
    assert!(
        write_snapshot(
            &mut write_failure,
            "device",
            1,
            "macos",
            "controller",
            unexpected_probe
        )
        .is_err()
    );
    assert_no_output(&write_failure);

    let mut flush_failure = Output {
        fail_flush: true,
        ..Output::default()
    };
    let error = write_snapshot(
        &mut flush_failure,
        "device",
        1,
        "macos",
        "controller",
        unexpected_probe,
    )
    .unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::BrokenPipe);
    assert_snapshot(&flush_failure, "device", 1, "controller", "not-applicable");
}
