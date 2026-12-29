use super::{parse_request, profile, snapshot, validate_binding, write_line};
use std::ffi::OsString;
use std::io::{self, Write};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const FLAG: &str = "--watch-feature-status";
const INTERVAL: Duration = Duration::from_secs(30);

pub fn watch_if_requested(
    args: impl Iterator<Item = OsString>,
    probe: impl FnMut() -> Option<(bool, bool)>,
    output: impl Write,
) -> io::Result<bool> {
    let Some((id, generation)) = parse_request(args, FLAG)? else {
        return Ok(false);
    };
    validate_binding(&id, generation)?;
    if (std::env::consts::OS, profile()) != ("macos", "full") {
        return Err(io::ErrorKind::Unsupported.into());
    }
    stream(&id, generation, probe, output, std::thread::sleep)?;
    Ok(true)
}

fn stream(
    id: &str,
    generation: u64,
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
        let snapshot = snapshot(id, generation, "macos", "full", &mut probe)?;
        write_line(
            &mut output,
            &serde_json::json!({ "sampledAt": sampled_at, "snapshot": snapshot }),
        )?;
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
}
