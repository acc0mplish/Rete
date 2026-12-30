use super::{
    STATUS_SLOT, login, process,
    profiles::{Profile, parse_profiles},
    trusted_console,
};
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

const TAILSCALE_BIN: &str = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
const LIST_TIMEOUT: Duration = Duration::from_secs(5);
const SWITCH_TIMEOUT: Duration = Duration::from_secs(25);

const ERR_UNAVAILABLE: &str = "Tailscale is unavailable";
const ERR_BUSY: &str = "Tailscale is busy";
const ERR_LIST: &str = "Could not list Tailscale accounts";
const ERR_UNKNOWN: &str = "Unknown Tailscale account";
const ERR_SELECTED: &str = "Tailscale account is already selected";
const ERR_SWITCH: &str = "Could not switch Tailscale account";
const ERR_VERIFY: &str = "Could not verify Tailscale account switch";
const ERR_ADD: &str = "Could not add Tailscale account";

fn command(args: &[&str]) -> Command {
    let mut cmd = Command::new(TAILSCALE_BIN);
    cmd.args(args)
        .current_dir("/Applications/Tailscale.app/Contents/MacOS")
        .env_clear()
        .env("SHLVL", "1")
        .env("TERM", "dumb")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    cmd
}

async fn run(args: &[&str], timeout: Duration) -> Option<Vec<u8>> {
    let mut cmd = command(args);
    tokio::time::timeout(timeout, async {
        let mut child = cmd.spawn().ok()?;
        let bytes = process::read_bounded(child.stdout.take()?).await.ok()?;
        child.wait().await.ok()?.success().then_some(bytes)
    })
    .await
    .ok()
    .flatten()
}

async fn list() -> Option<Vec<Profile>> {
    let bytes = run(&["switch", "--list", "--json"], LIST_TIMEOUT).await?;
    parse_profiles(&bytes)
}

fn pick_target(profiles: &[Profile], id: &str) -> Result<String, &'static str> {
    let profile = profiles
        .iter()
        .find(|profile| profile.id == id)
        .ok_or(ERR_UNKNOWN)?;
    if profile.selected {
        return Err(ERR_SELECTED);
    }
    Ok(profile.id.clone())
}

async fn switch(id: &str) -> Result<Vec<Profile>, String> {
    let before = list().await.ok_or_else(|| ERR_LIST.to_owned())?;
    let target = pick_target(&before, id).map_err(str::to_owned)?;
    // Only the id taken from a fresh listing is ever passed to the binary.
    if run(&["switch", &target], SWITCH_TIMEOUT).await.is_none() {
        return Err(ERR_SWITCH.to_owned());
    }
    let after = list().await.ok_or_else(|| ERR_LIST.to_owned())?;
    if !after
        .iter()
        .any(|profile| profile.id == target && profile.selected)
    {
        return Err(ERR_VERIFY.to_owned());
    }
    Ok(after)
}

#[tauri::command]
pub(crate) async fn tailscale_accounts(view: tauri::Webview) -> Result<Vec<Profile>, String> {
    if !trusted_console(&view) {
        return Err(ERR_UNAVAILABLE.to_owned());
    }
    let Ok(_permit) = STATUS_SLOT.try_acquire() else {
        return Err(ERR_BUSY.to_owned());
    };
    let result = list().await;
    if !trusted_console(&view) {
        return Err(ERR_UNAVAILABLE.to_owned());
    }
    result.ok_or_else(|| ERR_LIST.to_owned())
}

#[tauri::command]
pub(crate) async fn tailscale_switch_account(
    view: tauri::Webview,
    id: String,
) -> Result<Vec<Profile>, String> {
    if !trusted_console(&view) {
        return Err(ERR_UNAVAILABLE.to_owned());
    }
    let Ok(_permit) = STATUS_SLOT.try_acquire() else {
        return Err(ERR_BUSY.to_owned());
    };
    let result = switch(&id).await;
    if !trusted_console(&view) {
        return Err(ERR_UNAVAILABLE.to_owned());
    }
    result
}

#[tauri::command]
pub(crate) async fn tailscale_add_account(view: tauri::Webview) -> Result<Vec<Profile>, String> {
    if !trusted_console(&view) {
        return Err(ERR_UNAVAILABLE.to_owned());
    }
    let Ok(_permit) = STATUS_SLOT.try_acquire() else {
        return Err(ERR_BUSY.to_owned());
    };
    let added = matches!(
        tokio::time::timeout(login::MAX_LOGIN_DURATION, login::run(&view)).await,
        Ok(true)
    );
    if !trusted_console(&view) {
        return Err(ERR_UNAVAILABLE.to_owned());
    }
    if !added {
        return Err(ERR_ADD.to_owned());
    }
    let result = list().await;
    if !trusted_console(&view) {
        return Err(ERR_UNAVAILABLE.to_owned());
    }
    result.ok_or_else(|| ERR_LIST.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile(id: &str, selected: bool) -> Profile {
        Profile {
            id: id.to_owned(),
            account: String::new(),
            tailnet: String::new(),
            nickname: String::new(),
            selected,
        }
    }

    #[test]
    fn picks_exact_unselected_id_only() {
        let profiles = [profile("a", true), profile("ab", false)];
        assert!(matches!(pick_target(&profiles, "a"), Err(e) if e == ERR_SELECTED));
        assert_eq!(pick_target(&profiles, "ab"), Ok("ab".to_owned()));
        for bad in ["", "b", "a ", " ab", "AB"] {
            assert!(matches!(pick_target(&profiles, bad), Err(e) if e == ERR_UNKNOWN));
        }
    }
}
