#[cfg(rete_managed_otp_policy)]
#[path = "otp_prompt.rs"]
mod prompt;
use std::sync::atomic::{AtomicBool, Ordering};

#[cfg(rete_managed_app_lock)]
static VERIFYING: AtomicBool = AtomicBool::new(false);

pub(crate) struct VerificationGuard<'a>(&'a AtomicBool);

impl<'a> VerificationGuard<'a> {
    pub(crate) fn acquire(
        verifying: &'a AtomicBool,
        webview_label: &str,
        window_label: &str,
    ) -> Option<Self> {
        if webview_label != crate::CONSOLE || window_label != crate::CONSOLE {
            return None;
        }
        if verifying.swap(true, Ordering::Acquire) {
            return None;
        }
        Some(Self(verifying))
    }
}

impl Drop for VerificationGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

#[cfg(all(rete_managed_app_lock, not(rete_managed_otp_policy)))]
unsafe extern "C" {
    fn rete_verify_device_owner() -> std::ffi::c_int;
}

#[cfg(all(rete_managed_app_lock, not(rete_managed_otp_policy)))]
#[tauri::command]
pub(crate) async fn verify_app_owner(webview: tauri::Webview) -> bool {
    let Some(guard) =
        VerificationGuard::acquire(&VERIFYING, webview.label(), webview.window().label())
    else {
        return false;
    };

    tauri::async_runtime::spawn_blocking(move || {
        // Keep the guard until the native check ends, even if the caller stops waiting.
        let _guard = guard;
        // The native bridge is synchronous and must run off the main thread.
        unsafe { rete_verify_device_owner() == 1 }
    })
    .await
    .unwrap_or(false)
}

#[cfg(rete_managed_otp_policy)]
#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn verify_app_owner(webview: tauri::Webview, request_id: Option<String>) -> bool {
    use crate::totp::owner;
    owner::RUNTIME
        .verify(
            webview.label(),
            webview.window().label(),
            request_id.as_deref().and_then(owner::RequestId::parse),
            &VERIFYING,
            std::time::Instant::now,
            prompt::prepare,
        )
        .await
}

#[cfg(test)]
mod tests {
    use super::{AtomicBool, VerificationGuard};

    #[test]
    fn verification_requires_both_main_labels_and_is_exclusive_until_drop() {
        let verifying = AtomicBool::new(false);
        assert!(VerificationGuard::acquire(&verifying, "other", "main").is_none());
        assert!(VerificationGuard::acquire(&verifying, "main", "other").is_none());

        let guard = VerificationGuard::acquire(&verifying, "main", "main").unwrap();
        assert!(VerificationGuard::acquire(&verifying, "main", "main").is_none());
        drop(guard);
        assert!(VerificationGuard::acquire(&verifying, "main", "main").is_some());
    }
}
