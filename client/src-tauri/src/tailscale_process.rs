use super::TailscaleResult;
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
    time::timeout,
};

const STATUS_LIMIT: Duration = Duration::from_secs(3);
const MAX_OUTPUT_BYTES: usize = 1024 * 1024;

#[cfg(target_os = "macos")]
const CLI_PATH: Option<&str> = Some("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
#[cfg(target_os = "linux")]
const CLI_PATH: Option<&str> = Some("/usr/bin/tailscale");
#[cfg(windows)]
const CLI_PATH: Option<&str> = Some(r"C:\Program Files\Tailscale\tailscale.exe");
#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
const CLI_PATH: Option<&str> = None;

pub(super) async fn read_status() -> Result<Vec<u8>, TailscaleResult> {
    let path = CLI_PATH.ok_or(TailscaleResult::Unavailable)?;
    let directory = Path::new(path)
        .parent()
        .ok_or(TailscaleResult::Unavailable)?;
    let mut command = Command::new(path);
    command
        .args(["status", "--json"])
        .current_dir(directory)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(target_os = "macos")]
    command.envs([("SHLVL", "1"), ("TERM", "dumb")]);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW

    with_deadline(STATUS_LIMIT, async {
        let mut child = command.spawn().map_err(|_| TailscaleResult::Unavailable)?;
        let stdout = child.stdout.take().ok_or(TailscaleResult::Unavailable)?;
        let bytes = read_bounded(stdout).await?;
        let exit = child
            .wait()
            .await
            .map_err(|_| TailscaleResult::Unavailable)?;
        if !exit.success() {
            return Err(TailscaleResult::Unavailable);
        }
        Ok(bytes)
    })
    .await
}

pub(super) async fn with_deadline<T>(
    limit: Duration,
    operation: impl Future<Output = Result<T, TailscaleResult>>,
) -> Result<T, TailscaleResult> {
    timeout(limit, operation)
        .await
        .map_err(|_| TailscaleResult::Timeout)?
}

pub(super) async fn read_bounded(
    stdout: impl AsyncRead + Unpin,
) -> Result<Vec<u8>, TailscaleResult> {
    let mut bytes = Vec::new();
    stdout
        .take((MAX_OUTPUT_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| TailscaleResult::Unavailable)?;
    if bytes.len() > MAX_OUTPUT_BYTES {
        return Err(TailscaleResult::Invalid);
    }
    Ok(bytes)
}
