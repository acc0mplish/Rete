//! Local 1Password and Bitwarden CLI password reads for an authorized user.
//!
//! Each verified CLI is executed directly without a shell, with stdin/stderr
//! closed, a bounded stdout reader and a hard 60s kill/reap deadline. Only
//! HOME and, for Bitwarden, the inherited BW_SESSION reach the child. Credential
//! bytes are returned only as a zeroizing buffer and failures stay data-free.

#![forbid(unsafe_code)]

#[cfg(feature = "vault-bitwarden")]
use std::ffi::{OsStr, OsString};
use std::io::{self, Read};
use std::os::fd::OwnedFd;
#[cfg(feature = "vault-bitwarden")]
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::net::UnixStream;
#[cfg(feature = "vault-one-password")]
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

use zeroize::Zeroizing;

use super::ProviderFailure;

const READ_TIMEOUT: Duration = Duration::from_secs(60);
#[cfg(feature = "vault-one-password")]
const URI_PREFIX: &str = "op://";

#[cfg(feature = "vault-one-password")]
pub(super) fn read_password(uri: &str) -> Result<Zeroizing<Vec<u8>>, ProviderFailure> {
    if !is_canonical_uri(uri) {
        return Err(ProviderFailure::NotFound);
    }
    let Some(deadline) = Instant::now().checked_add(READ_TIMEOUT) else {
        return Err(ProviderFailure::Unavailable);
    };
    let cli: PathBuf = super::op_trust::verified_cli(deadline)?;

    let mut command = Command::new(cli);
    command.arg("read").arg("--no-newline").arg(uri);
    execute(command, deadline)
}

#[cfg(feature = "vault-bitwarden")]
pub(super) fn read_bitwarden_password(
    item_id: &str,
) -> Result<Zeroizing<Vec<u8>>, ProviderFailure> {
    let _binding = super::BitwardenBinding::new(item_id).map_err(|_| ProviderFailure::NotFound)?;
    let Some(deadline) = Instant::now().checked_add(READ_TIMEOUT) else {
        return Err(ProviderFailure::Unavailable);
    };
    let cli = super::op_trust::verified_bw_cli(deadline)?;
    if !bitwarden_appdata_supported(std::env::var_os("BITWARDENCLI_APPDATA_DIR").as_deref()) {
        return Err(ProviderFailure::Unavailable);
    }
    let session = bitwarden_session(std::env::var_os("BW_SESSION"))?;
    execute_with_session(bitwarden_command(cli, item_id), deadline, session)
}

#[cfg(feature = "vault-bitwarden")]
fn bitwarden_appdata_supported(value: Option<&OsStr>) -> bool {
    match value {
        None => true,
        Some(path) => path.is_empty(),
    }
}

#[cfg(feature = "vault-bitwarden")]
fn bitwarden_session(value: Option<OsString>) -> Result<Zeroizing<Vec<u8>>, ProviderFailure> {
    let session = value
        .filter(|session| !session.is_empty())
        .ok_or(ProviderFailure::Denied)?;
    Ok(Zeroizing::new(session.into_vec()))
}

#[cfg(feature = "vault-bitwarden")]
fn bitwarden_command(cli: std::path::PathBuf, item_id: &str) -> Command {
    let mut command = Command::new(cli);
    command
        .arg("get")
        .arg("password")
        .arg(item_id)
        .arg("--raw")
        .arg("--nointeraction");
    command
}

fn execute(command: Command, deadline: Instant) -> Result<Zeroizing<Vec<u8>>, ProviderFailure> {
    run(command, deadline, None)
}

#[cfg(feature = "vault-bitwarden")]
fn execute_with_session(
    command: Command,
    deadline: Instant,
    session: Zeroizing<Vec<u8>>,
) -> Result<Zeroizing<Vec<u8>>, ProviderFailure> {
    run(command, deadline, Some(session))
}

fn run(
    mut command: Command,
    deadline: Instant,
    session: Option<Zeroizing<Vec<u8>>>,
) -> Result<Zeroizing<Vec<u8>>, ProviderFailure> {
    let (parent_stream, child_stream) =
        UnixStream::pair().map_err(|_| ProviderFailure::Unavailable)?;
    let child_stdout: OwnedFd = child_stream.into();

    command
        .stdin(Stdio::null())
        .stdout(Stdio::from(child_stdout))
        .stderr(Stdio::null())
        .env_clear();
    if let Some(home) = std::env::var_os("HOME") {
        command.env("HOME", home);
    }
    #[cfg(feature = "vault-bitwarden")]
    if let Some(session) = session {
        // Borrow only for Command::env. std copies the value into Command and
        // the OS copies it into the child; this module cannot wipe those copies.
        command.env("BW_SESSION", OsStr::from_bytes(session.as_slice()));
        drop(session);
    }
    #[cfg(not(feature = "vault-bitwarden"))]
    let _ = session;

    if Instant::now() >= deadline {
        return Err(ProviderFailure::Unavailable);
    }
    let mut child = command.spawn().map_err(|_| ProviderFailure::Unavailable)?;
    drop(command);

    let mut reader = DeadlineReader {
        stream: parent_stream,
        deadline,
        timed_out: false,
    };
    let outcome = super::op_reader::read_field(&mut reader);
    let timed_out = reader.timed_out;
    drop(reader);

    match outcome {
        Ok(bytes) => {
            if timed_out {
                terminate(&mut child);
                return Err(ProviderFailure::Unavailable);
            }
            match wait_for_exit(&mut child, deadline) {
                Some(status) if status.success() => {
                    if bytes.is_empty() {
                        Err(ProviderFailure::EmptyCredential)
                    } else {
                        Ok(bytes)
                    }
                }
                _ => {
                    terminate(&mut child);
                    Err(ProviderFailure::Unavailable)
                }
            }
        }
        Err(failure) => {
            if timed_out {
                terminate(&mut child);
                return Err(ProviderFailure::Unavailable);
            }
            match failure {
                ProviderFailure::EmptyCredential => match wait_for_exit(&mut child, deadline) {
                    Some(status) if status.success() => Err(ProviderFailure::EmptyCredential),
                    _ => {
                        terminate(&mut child);
                        Err(ProviderFailure::Unavailable)
                    }
                },
                failure => {
                    terminate(&mut child);
                    Err(failure)
                }
            }
        }
    }
}

#[cfg(feature = "vault-one-password")]
fn is_canonical_uri(uri: &str) -> bool {
    if !uri.starts_with(URI_PREFIX) || uri.bytes().any(|byte| byte.is_ascii_control()) {
        return false;
    }
    let Some(rest) = uri.strip_prefix(URI_PREFIX) else {
        return false;
    };
    let Some(reference) = rest.strip_suffix("/password") else {
        return false;
    };
    let Some((vault, item)) = reference.split_once('/') else {
        return false;
    };
    super::op_reference::parse(vault, item).is_ok()
}

pub(super) fn wait_for_exit(child: &mut Child, deadline: Instant) -> Option<ExitStatus> {
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                return (Instant::now() < deadline).then_some(status);
            }
            Ok(None) => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return None;
                }
                std::thread::sleep(remaining.min(Duration::from_millis(10)));
            }
            Err(_) => return None,
        }
    }
}

pub(super) fn terminate(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

struct DeadlineReader {
    stream: UnixStream,
    deadline: Instant,
    timed_out: bool,
}

impl Read for DeadlineReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let now = Instant::now();
        let remaining = self.deadline.saturating_duration_since(now);
        if remaining.is_zero() {
            self.timed_out = true;
            return Err(io::Error::new(io::ErrorKind::TimedOut, "deadline"));
        }
        let remaining = remaining.max(Duration::from_millis(1));
        self.stream
            .set_read_timeout(Some(remaining))
            .map_err(|_| io::Error::other("timeout"))?;
        match self.stream.read(buf) {
            Ok(read) => Ok(read),
            Err(error) if is_timeout(&error) => {
                self.timed_out = true;
                Err(io::Error::new(io::ErrorKind::TimedOut, "deadline"))
            }
            Err(error) => Err(error),
        }
    }
}

fn is_timeout(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const SYNTHETIC: &str = "rete-synthetic-secret:test:value";

    fn deadline_in(timeout: Duration) -> Instant {
        Instant::now()
            .checked_add(timeout)
            .expect("deadline within range")
    }

    #[test]
    fn execute_reads_exact_stdout_without_hanging() {
        let mut command = Command::new("/usr/bin/printf");
        command.arg("%s").arg(SYNTHETIC);
        let deadline = deadline_in(Duration::from_secs(2));
        let result = execute(command, deadline).expect("synthetic output");
        assert_eq!(&*result, SYNTHETIC.as_bytes());
    }

    #[test]
    fn execute_passes_arguments_without_a_shell() {
        let literal = "synthetic; $(synthetic) | synthetic 'quoted'";
        let mut command = Command::new("/usr/bin/printf");
        command.arg("%s").arg(literal);
        let deadline = deadline_in(Duration::from_secs(2));
        let result = execute(command, deadline).expect("literal arguments");
        assert_eq!(&*result, literal.as_bytes());
    }

    #[test]
    fn execute_maps_nonzero_exit_with_empty_stdout_to_unavailable() {
        let command = Command::new("/usr/bin/false");
        let deadline = deadline_in(Duration::from_secs(2));
        let result = execute(command, deadline);
        assert_eq!(result.err(), Some(ProviderFailure::Unavailable));
    }

    #[test]
    fn wait_for_exit_rejects_reaped_success_after_deadline() {
        let mut child = Command::new("/usr/bin/true")
            .stdout(Stdio::null())
            .spawn()
            .expect("spawn true");
        let status = child.wait().expect("reap true");
        assert!(status.success());
        let deadline = Instant::now()
            .checked_sub(Duration::from_millis(1))
            .expect("expired deadline");
        assert!(wait_for_exit(&mut child, deadline).is_none());
    }

    #[test]
    fn execute_kills_child_at_timeout() {
        let mut command = Command::new("/bin/sleep");
        command.arg("30");
        let started = Instant::now();
        let deadline = deadline_in(Duration::from_millis(200));
        let result = execute(command, deadline);
        assert_eq!(result.err(), Some(ProviderFailure::Unavailable));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[cfg(feature = "vault-bitwarden")]
    #[test]
    fn bitwarden_session_requires_non_empty_value() {
        use std::ffi::OsString;
        assert_eq!(bitwarden_session(None).err(), Some(ProviderFailure::Denied));
        assert_eq!(
            bitwarden_session(Some(OsString::new())).err(),
            Some(ProviderFailure::Denied)
        );
        let session = bitwarden_session(Some(OsString::from("synthetic-test-session")))
            .expect("synthetic session");
        assert_eq!(session.as_slice(), b"synthetic-test-session".as_slice());
    }

    #[cfg(feature = "vault-bitwarden")]
    #[test]
    fn bitwarden_appdata_check_rejects_custom_profile() {
        use std::ffi::OsStr;
        assert!(bitwarden_appdata_supported(None));
        assert!(bitwarden_appdata_supported(Some(OsStr::new(""))));
        assert!(!bitwarden_appdata_supported(Some(OsStr::new(
            "/synthetic/custom-bitwarden-profile"
        ))));
        assert!(!bitwarden_appdata_supported(Some(OsStr::new(
            "/synthetic/other-profile"
        ))));
    }

    #[cfg(feature = "vault-bitwarden")]
    #[test]
    fn bitwarden_command_uses_direct_fixed_arguments() {
        let command = bitwarden_command("/synthetic/bw".into(), "synthetic-item");
        assert_eq!(command.get_program().to_str(), Some("/synthetic/bw"));
        let args: Vec<_> = command
            .get_args()
            .map(|arg| arg.to_str().expect("synthetic utf8 argument"))
            .collect();
        assert_eq!(
            args,
            [
                "get",
                "password",
                "synthetic-item",
                "--raw",
                "--nointeraction"
            ]
        );
    }
}
