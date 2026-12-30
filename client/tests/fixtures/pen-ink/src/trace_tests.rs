use super::{run, validate_trace};
use std::ffi::OsString;
use std::fmt::Write as _;
use std::io::Cursor;

fn fixed_trace() -> String {
    let mut trace = String::from("rete-pen-v1\n");
    for pressure in 1..=64 {
        writeln!(
            trace,
            "16 32 {pressure} {} {} 1",
            pressure - 33,
            33 - pressure
        )
        .unwrap();
    }
    trace.push_str("16 32 0 31 -31 0\n");
    trace
}

#[test]
fn canonical_trace_maps_all_samples() {
    let trace = fixed_trace();
    let samples = validate_trace(trace.as_bytes()).unwrap();
    assert_eq!(samples.len(), 65);
    for (index, sample) in samples.iter().enumerate() {
        let contact = index < 64;
        assert_eq!((sample.x, sample.y), (16.0, 32.0));
        assert_eq!(sample.contact, contact);
        let pressure = if contact {
            (index + 1) as f32 / 64.0
        } else {
            0.0
        };
        assert_eq!(sample.pressure, pressure);
        let tilt_x = index.min(63) as f32 - 32.0;
        assert_eq!((sample.tilt_x, sample.tilt_y), (tilt_x, -tilt_x));
    }
}

#[test]
fn rejects_noncanonical_encoding_and_truncation() {
    let trace = fixed_trace();
    let mut invalid_utf8 = trace.as_bytes().to_vec();
    invalid_utf8[0] = 0xff;
    assert!(validate_trace(invalid_utf8.as_slice()).is_err());

    for bad in [
        trace.replace('\n', "\r\n"),
        trace.replacen("16 32", "16  32", 1),
        trace.replacen("16 32 1 ", "16 32 01 ", 1),
        trace.trim_end_matches('\n').to_owned(),
        trace.lines().take(33).collect::<Vec<_>>().join("\n") + "\n",
        format!("{trace}\n"),
    ] {
        assert!(validate_trace(bad.as_bytes()).is_err(), "{bad:?}");
    }
}

#[test]
fn rejects_changes_to_stroke_scope_and_order() {
    let trace = fixed_trace();
    for (original, changed) in [
        ("rete-pen-v1", "rete-pen-v2"),
        ("16 32 1 -32 32 1", "17 32 1 -32 32 1"),
        ("16 32 1 -32 32 1", "16 32 2 -32 32 1"),
        ("16 32 1 -32 32 1", "16 32 1 -31 32 1"),
        ("16 32 1 -32 32 1", "16 32 1 -32 31 1"),
        ("16 32 1 -32 32 1", "16 32 1 -32 32 0"),
        ("16 32 0 31 -31 0", "16 32 0 31 -31 1"),
    ] {
        let bad = trace.replacen(original, changed, 1);
        assert_ne!(bad, trace);
        assert!(validate_trace(bad.as_bytes()).is_err(), "{changed}");
    }

    let mut rows: Vec<_> = trace.split_inclusive('\n').collect();
    rows.swap(1, 2);
    assert!(validate_trace(rows.concat().as_bytes()).is_err());
}

#[test]
fn rejects_extra_data_after_reading_only_one_extra_byte() {
    let trace = fixed_trace();
    let mut input = Cursor::new(format!("{trace}{}", "x".repeat(100)));
    assert!(validate_trace(&mut input).is_err());
    assert_eq!(input.position(), trace.len() as u64 + 1);
}

#[test]
fn rejects_missing_unknown_and_extra_arguments() {
    for args in [
        vec![],
        vec!["--live"],
        vec!["--synthetic", "--live"],
        vec!["--synthetic", "--synthetic"],
    ] {
        let args = args.into_iter().map(OsString::from);
        assert_eq!(run(args, &b""[..]), Err("expected exactly --synthetic"));
    }
}

#[cfg(not(windows))]
#[test]
fn canonical_trace_cannot_issue_receipt_outside_windows() {
    assert_eq!(
        run([OsString::from("--synthetic")], fixed_trace().as_bytes()),
        Err("Windows Ink unavailable on this host")
    );
}
