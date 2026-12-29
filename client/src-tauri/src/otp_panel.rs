#[path = "otp_panel_engine.rs"]
mod engine;

#[cfg(rete_managed_otp_policy)]
#[path = "otp_panel_ffi.rs"]
mod ffi;
#[cfg(rete_managed_otp_policy)]
#[path = "otp_panel_runtime.rs"]
mod runtime;

#[cfg(rete_managed_otp_policy)]
use {objc2::MainThreadMarker, objc2_app_kit::NSWindow, tauri::WebviewWindow};

#[cfg(rete_managed_otp_policy)]
struct PendingPanel(Option<u64>);

#[cfg(rete_managed_otp_policy)]
impl Drop for PendingPanel {
    fn drop(&mut self) {
        if let Some(token) = self.0 {
            runtime::close(token, false);
        }
    }
}

#[cfg(rete_managed_otp_policy)]
pub(crate) fn open(window: WebviewWindow, register: bool, korean: bool) -> bool {
    use tauri::Manager;

    if window.label() != crate::CONSOLE
        || window.as_ref().window().label() != crate::CONSOLE
        || !super::authorized(
            if register {
                super::Operation::Register
            } else {
                super::Operation::Display
            },
            Some(env!("RETE_NATIVE_OTP_POLICY")),
            true,
        )
    {
        return false;
    }
    let bundle = window.app_handle().config().identifier.clone();
    let Some(token) = runtime::reserve(register, bundle, window.clone()) else {
        return false;
    };

    // The reservation pins authorization before handing work to the main queue.
    let pending = PendingPanel(Some(token));
    if let Some(main) = MainThreadMarker::new() {
        return open_on_main(main, &window, pending, register, korean);
    }

    let (result, opened) = std::sync::mpsc::channel();
    let parent = window.clone();
    window
        .run_on_main_thread(move || {
            let success = MainThreadMarker::new()
                .is_some_and(|main| open_on_main(main, &parent, pending, register, korean));
            let _ = result.send(success);
        })
        .is_ok()
        && opened.recv().unwrap_or(false)
}

#[cfg(rete_managed_otp_policy)]
fn open_on_main(
    _main: MainThreadMarker,
    window: &WebviewWindow,
    mut pending: PendingPanel,
    register: bool,
    korean: bool,
) -> bool {
    let Some(token) = pending.0 else {
        return false;
    };
    let Ok(parent) = window.ns_window() else {
        return false;
    };
    // SAFETY: Tauri provides this window's NSWindow on the main thread.
    let Some(native) = (unsafe { parent.cast::<NSWindow>().as_ref() }) else {
        return false;
    };
    if !native.isVisible() || !native.isKeyWindow() || !runtime::current(token) {
        return false;
    }
    // SAFETY: The checked parent is live on the main thread for this call.
    if unsafe { ffi::rete_otp_panel_open(parent, token, register.into(), korean.into()) } != 1 {
        return false;
    }
    pending.0 = None;
    true
}
