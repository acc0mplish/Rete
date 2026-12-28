use std::ffi::c_int;
use std::sync::atomic::{AtomicBool, Ordering};

static VERIFYING: AtomicBool = AtomicBool::new(false);

struct VerificationGuard;

impl VerificationGuard {
    fn acquire(webview_label: &str, window_label: &str) -> Option<Self> {
        if webview_label != crate::CONSOLE || window_label != crate::CONSOLE {
            return None;
        }
        if VERIFYING.swap(true, Ordering::Acquire) {
            return None;
        }
        Some(Self)
    }
}

impl Drop for VerificationGuard {
    fn drop(&mut self) {
        VERIFYING.store(false, Ordering::Release);
    }
}

unsafe extern "C" {
    fn rete_verify_device_owner() -> c_int;
}

#[tauri::command]
pub(crate) async fn verify_app_owner(webview: tauri::Webview) -> bool {
    let Some(guard) = VerificationGuard::acquire(webview.label(), webview.window().label()) else {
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

#[cfg(test)]
mod tests {
    use super::VerificationGuard;

    #[test]
    fn verification_requires_both_main_labels_and_is_exclusive_until_drop() {
        assert!(VerificationGuard::acquire("other", "main").is_none());
        assert!(VerificationGuard::acquire("main", "other").is_none());

        let guard = VerificationGuard::acquire("main", "main").unwrap();
        assert!(VerificationGuard::acquire("main", "main").is_none());
        drop(guard);
        assert!(VerificationGuard::acquire("main", "main").is_some());
    }
}
