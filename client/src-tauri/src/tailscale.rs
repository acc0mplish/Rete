use serde::Serialize;
use tokio::sync::Semaphore;

#[path = "tailscale_process.rs"]
mod process;
#[path = "tailscale_status.rs"]
mod status;
#[cfg(test)]
#[path = "tailscale_tests.rs"]
mod tests;

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Peer {
    dns_name: Option<String>,
    ipv4: Option<String>,
    ipv6: Option<String>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub(crate) enum TailscaleResult {
    Ok { peers: Vec<Peer>, truncated: bool },
    Unavailable,
    SignedOut,
    Timeout,
    Invalid,
    Busy,
}

static STATUS_SLOT: Semaphore = Semaphore::const_new(1);

fn trusted_console(view: &tauri::Webview) -> bool {
    #[cfg(windows)]
    if crate::winsvc::is_agent() {
        return false;
    }
    view.label() == crate::CONSOLE
        && view.window().label() == crate::CONSOLE
        && crate::console::is_console_page(view)
}

#[tauri::command]
pub(crate) async fn tailscale_peers(view: tauri::Webview) -> TailscaleResult {
    if !trusted_console(&view) {
        return TailscaleResult::Unavailable;
    }
    let Ok(_permit) = STATUS_SLOT.try_acquire() else {
        return TailscaleResult::Busy;
    };
    let output = process::read_status().await;
    if !trusted_console(&view) {
        return TailscaleResult::Unavailable;
    }
    match output {
        Ok(bytes) => status::parse(&bytes),
        Err(result) => result,
    }
}
