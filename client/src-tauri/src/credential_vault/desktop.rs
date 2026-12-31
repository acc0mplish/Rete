//! Native explicit approval dialog for desktop vault actions (#115).
//!
//! Every pairing or vault test shows a cancellation-default alert with the
//! selected provider, the target server and only the six-digit device code.
//! Item identifiers, vault identifiers and credentials never appear. Any
//! scheduling failure, invalid input or closed alert fails closed (denied).

use std::sync::mpsc;
use std::time::Duration;

use objc2::MainThreadMarker;
use objc2_app_kit::{NSAlert, NSAlertStyle};
use objc2_foundation::NSString;
use tauri::AppHandle;

/// How long a worker waits for the user to answer before failing closed.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(300);

/// Shows a cancellation-default native alert describing `action` ("test" or
/// "pair") for `provider` ("onePassword" or "bitwarden"), `server` and the
/// six-digit `code`. Returns `true` only when the user explicitly approves.
#[allow(clippy::too_many_arguments)]
pub(crate) fn confirm(
    app: &AppHandle,
    server: &str,
    code: &str,
    provider: &str,
    action: &str,
) -> bool {
    let Some(label) = provider_label(provider) else {
        return false;
    };
    if !matches!(action, "test" | "pair") {
        return false;
    }
    let server = display_safe(server);
    let code = display_safe(code);
    let action = action.to_owned();
    let (tx, rx) = mpsc::channel();
    let scheduled = app.run_on_main_thread(move || {
        let approved = show(&server, &code, label, &action);
        // A closed receiver only means the caller already gave up.
        let _ = tx.send(approved);
    });
    if scheduled.is_err() {
        return false;
    }
    rx.recv_timeout(ANSWER_TIMEOUT).unwrap_or(false)
}

fn provider_label(provider: &str) -> Option<&'static str> {
    match provider {
        "onePassword" => Some("1Password"),
        "bitwarden" => Some("Bitwarden"),
        _ => None,
    }
}

/// Keeps only printable single-line text so a server name cannot forge dialog
/// lines or inject control characters. Device codes are plain digits.
fn display_safe(value: &str) -> String {
    value
        .chars()
        .filter(|c| !c.is_control())
        .take(200)
        .collect()
}

fn show(server: &str, code: &str, provider: &str, action: &str) -> bool {
    let Some(mtm) = MainThreadMarker::new() else {
        return false;
    };
    let korean = matches!(crate::i18n::current(), crate::i18n::Lang::Ko);
    let (title, body, cancel, proceed) = strings(korean, provider, server, code, action);
    let alert = NSAlert::new(mtm);
    alert.setAlertStyle(NSAlertStyle::Informational);
    alert.setMessageText(&NSString::from_str(&title));
    alert.setInformativeText(&NSString::from_str(&body));
    // First button is the default (Return): "Cancel", so Return never approves.
    alert.addButtonWithTitle(&NSString::from_str(&cancel));
    alert.addButtonWithTitle(&NSString::from_str(&proceed));
    crate::tray::front_panel(mtm, &alert.window());
    alert.runModal() == objc2_app_kit::NSAlertSecondButtonReturn
}

fn strings(
    korean: bool,
    provider: &str,
    server: &str,
    code: &str,
    action: &str,
) -> (String, String, String, String) {
    if korean {
        let title = format!("Rete에서 {provider}를 사용할까요?");
        let body = if action == "pair" {
            format!(
                "Rete가 {server}의 기기 코드 {code}로 첫 페어링을 하기 위해 {provider}에서 페어링 값을 읽습니다. 이 확인을 승인해야 진행됩니다."
            )
        } else {
            format!(
                "Rete가 {server}의 기기 코드 {code}에 사용할 {provider} 보관함 항목에 접근할 수 있는지 확인합니다. 이 확인을 승인해야 진행됩니다."
            )
        };
        (title, body, "취소".to_owned(), "계속".to_owned())
    } else {
        let title = format!("Use {provider} with Rete?");
        let body = if action == "pair" {
            format!(
                "Rete will read the pairing value from {provider} for a first pairing of device code {code} on {server}. Nothing is read unless you approve."
            )
        } else {
            format!(
                "Rete will test whether it can reach the {provider} vault item for device code {code} on {server}. Nothing is read unless you approve."
            )
        };
        (title, body, "Cancel".to_owned(), "Continue".to_owned())
    }
}
