use std::io::{self, BufRead, Write};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use super::{Authorization, Binding};
use crate::host::power::new_session_hold;

fn marker(status: &str) -> io::Result<()> {
    let mut stdout = io::stdout().lock();
    writeln!(stdout, "\nRETE_HOLD {status}")?;
    stdout.flush()
}

#[test]
#[ignore = "Requires explicit synthetic power test driver and local stdin commands"]
fn temporary_hold_driver() -> io::Result<()> {
    if std::env::var("RETE_TEST_SYNTHETIC_HOLD").as_deref() != Ok("1") {
        return Err(io::Error::other("RETE_TEST_SYNTHETIC_HOLD=1 is required"));
    }

    let deadline = Instant::now() + Duration::from_secs(45);
    let binding = Binding {
        owner_epoch: 1,
        device_id: 1,
        connection_epoch: 1,
    };
    let mut hold = new_session_hold(binding);
    let (sender, commands) = mpsc::sync_channel(1);

    // Only the receiver owns the hold. The reader may remain blocked on stdin
    // until process exit, so the driver must never join it.
    thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        let mut line = String::new();
        loop {
            line.clear();
            match stdin.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => {
                    let Some(command) = line.strip_suffix('\n') else {
                        break;
                    };
                    if sender.send(Ok(command.to_owned())).is_err() {
                        break;
                    }
                }
                Err(error) => {
                    let _ = sender.send(Err(error));
                    break;
                }
            }
        }
    });

    marker("READY")?;
    while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
        let command = match commands.recv_timeout(remaining) {
            Ok(command) => command?,
            Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(()),
            Err(mpsc::RecvTimeoutError::Timeout) => break,
        };
        if Instant::now() >= deadline {
            break;
        }
        let status = match command.as_str() {
            "allow" => {
                hold.update(binding, Authorization::Allowed);
                "ALLOWED"
            }
            "deny" => {
                hold.update(binding, Authorization::Denied);
                "DENIED"
            }
            "acquire" if hold.request(binding) => "HELD",
            "acquire" => "BLOCKED",
            "release" => {
                hold.release(binding);
                "RELEASED"
            }
            "end" => {
                hold.end();
                "ENDED"
            }
            "quit" => {
                hold.end();
                return marker("EXIT");
            }
            _ => return Err(io::Error::other("invalid synthetic hold command")),
        };
        marker(status)?;
    }
    Err(io::Error::other("synthetic hold driver timed out"))
}
