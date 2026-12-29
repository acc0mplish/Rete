use super::{parse_request, profile, snapshot, validate_binding, write_line};
use std::ffi::OsString;
use std::io::{self, Write};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const FLAG: &str = "--watch-feature-status";
const HOST_CHECKS_FLAG: &str = "--watch-host-checks";
const INTERVAL: Duration = Duration::from_secs(30);

pub fn watch_if_requested(
    args: impl Iterator<Item = OsString>,
    probe: impl FnMut() -> Option<(bool, bool)>,
    output: impl Write,
) -> io::Result<bool> {
    let mut args = args.peekable();
    let host_checks = args.peek().is_some_and(|flag| {
        let bytes = flag.as_encoded_bytes();
        bytes == HOST_CHECKS_FLAG.as_bytes()
            || bytes
                .strip_prefix(HOST_CHECKS_FLAG.as_bytes())
                .is_some_and(|suffix| suffix.starts_with(b"="))
    });
    let flag = if host_checks { HOST_CHECKS_FLAG } else { FLAG };
    let Some((id, generation)) = parse_request(args, flag)? else {
        return Ok(false);
    };
    validate_binding(&id, generation)?;
    if (std::env::consts::OS, profile()) != ("macos", "full") {
        return Err(io::ErrorKind::Unsupported.into());
    }
    stream(
        &id,
        generation,
        host_checks,
        probe,
        output,
        std::thread::sleep,
    )?;
    Ok(true)
}

fn stream(
    id: &str,
    generation: u64,
    host_checks: bool,
    mut probe: impl FnMut() -> Option<(bool, bool)>,
    mut output: impl Write,
    mut wait: impl FnMut(Duration),
) -> io::Result<()> {
    loop {
        let sampled_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(io::Error::other)?
            .as_millis();
        let sampled_at = u64::try_from(sampled_at).map_err(io::Error::other)?;
        let (screen, input) = probe().ok_or(io::ErrorKind::Unsupported)?;
        let snapshot = snapshot(id, generation, "macos", "full", || Some((screen, input)))?;
        let mut sample = serde_json::json!({ "sampledAt": sampled_at, "snapshot": snapshot });
        if host_checks {
            sample["checks"] = serde_json::json!({ "screen": screen, "input": input });
        }
        write_line(&mut output, &sample)?;
        wait(INTERVAL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[derive(Default)]
    struct Output {
        bytes: Vec<u8>,
        flushes: usize,
        fail_write: bool,
    }

    impl Write for Output {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            if self.flushes == 1 && self.fail_write {
                return Err(io::ErrorKind::BrokenPipe.into());
            }
            self.bytes.write(bytes)
        }

        fn flush(&mut self) -> io::Result<()> {
            self.flushes += 1;
            if self.flushes == 2 {
                return Err(io::ErrorKind::BrokenPipe.into());
            }
            Ok(())
        }
    }

    #[test]
    fn samples_immediately_and_resamples_after_each_wait_until_output_fails() {
        for fail_write in [true, false] {
            let probes = Cell::new(0);
            let waits = Cell::new(0);
            let mut output = Output {
                fail_write,
                ..Output::default()
            };
            let error = stream(
                "device",
                7,
                false,
                || {
                    assert_eq!(probes.get(), waits.get());
                    probes.set(probes.get() + 1);
                    Some((waits.get() == 0, true))
                },
                &mut output,
                |delay| {
                    assert_eq!(delay, Duration::from_secs(30));
                    assert_eq!(probes.get(), waits.get() + 1);
                    waits.set(waits.get() + 1);
                },
            )
            .unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::BrokenPipe);
            assert_eq!(probes.get(), 2);
            assert_eq!(waits.get(), 1);

            let lines: Vec<_> = std::str::from_utf8(&output.bytes)
                .unwrap()
                .lines()
                .collect();
            assert_eq!(lines.len(), if fail_write { 1 } else { 2 });
            assert_eq!(output.flushes, lines.len());
            assert!(output.bytes.ends_with(b"\n"));
            for (line, status) in lines.iter().zip(["available", "permission-required"]) {
                let sample: serde_json::Value = serde_json::from_str(line).unwrap();
                let sampled_at = sample["sampledAt"].as_u64().unwrap();
                assert!(sampled_at > 0);
                assert_eq!(
                    sample,
                    serde_json::json!({
                        "sampledAt": sampled_at,
                        "snapshot": {
                            "schemaVersion": 1,
                            "id": "device",
                            "generation": 7,
                            "os": "macos",
                            "version": env!("CARGO_PKG_VERSION"),
                            "features": { "profile": "full", "modules": { "core.host": status } },
                        }
                    })
                );
            }
        }
    }

    #[test]
    fn host_checks_share_one_probe_with_snapshot_for_each_permission_pair() {
        for (screen, input) in [(false, false), (false, true), (true, false), (true, true)] {
            let mut calls = 0;
            let mut output = Vec::new();
            let error = stream(
                "device",
                7,
                true,
                || {
                    calls += 1;
                    (calls == 1).then_some((screen, input))
                },
                &mut output,
                |delay| assert_eq!(delay, INTERVAL),
            )
            .unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::Unsupported);
            assert_eq!(calls, 2);
            let line = std::str::from_utf8(&output).unwrap();
            assert!(line.ends_with('\n'));
            assert_eq!(line.lines().count(), 1);
            let sample: serde_json::Value = serde_json::from_str(line).unwrap();
            assert_eq!(
                sample["checks"],
                serde_json::json!({ "screen": screen, "input": input })
            );
            let expected = if screen && input {
                "available"
            } else {
                "permission-required"
            };
            assert_eq!(
                sample["snapshot"]["features"]["modules"]["core.host"],
                expected
            );
        }
    }

    #[test]
    fn host_checks_validate_cli_before_probing() {
        for args in [
            ["--watch-host-checks=device", "device", "7"],
            [HOST_CHECKS_FLAG, "bad id", "7"],
            [HOST_CHECKS_FLAG, "device", "01"],
        ] {
            let mut output = Vec::new();
            let error = watch_if_requested(
                args.into_iter().map(OsString::from),
                || panic!("invalid request reached probe"),
                &mut output,
            )
            .unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
            assert!(output.is_empty());
        }
    }
}
