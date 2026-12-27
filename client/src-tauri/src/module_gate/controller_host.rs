//! Minimal `crate::host` stand-in for the `profile-controller` build.
//!
//! Controller builds do not compile `client/src-tauri/src/host/` (the manifest
//! declares that directory as the `core.host` host-side code path, and the
//! controller seed has no `Host` role). The desktop controller still keeps its
//! local UI, so this stub provides the host-facing status/action surface those
//! UI modules reference without pulling any host-side module into dep-info.
//!
//! The controller profile never starts an in-process host: `HostService` here
//! is inert, local actions are no-ops, and host-only settings report their
//! disabled defaults.

#![allow(dead_code)]

use std::sync::{Arc, LazyLock};

use crate::status::StatusHub;

/// Host command sent to the in-process host service (inert in controller builds).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostCmd {
    KickAll,
    NewCode,
}

/// Host reclaim-code holder (inert in controller builds).
#[derive(Clone, Default)]
pub struct HostCode;

/// Inert host service handle.
pub struct HostService;

/// Inert pairing/identity gate.
pub struct DesktopGate;

impl DesktopGate {
    pub fn new_pairing_code(&self) {}
    pub fn forget_paired(&self) {}
    pub fn set_view_only(&self, _on: bool) {}
    pub fn set_module_enabled(&self, _module: &str, _on: bool) -> bool {
        false
    }
}

impl HostService {
    pub fn start(_hub: StatusHub, _code: HostCode) -> Self {
        Self
    }

    pub fn send(&self, _cmd: HostCmd) {}

    pub fn gate(&self) -> &Arc<DesktopGate> {
        static GATE: LazyLock<Arc<DesktopGate>> = LazyLock::new(|| Arc::new(DesktopGate));
        &GATE
    }
}

/// Toggle "lock screen when remote control ends" (host setting; saved only when
/// a host updates it, so the controller build just mirrors the hub default).
pub(crate) fn set_lock_on_end(hub: &StatusHub, on: bool) {
    hub.send_modify(|s| s.host.lock_on_end = Some(on));
}

/// Toggle "prevent automatic sleep" (macOS host setting).
pub(crate) fn set_prevent_sleep(hub: &StatusHub, on: bool) {
    hub.send_modify(|s| s.host.prevent_sleep = Some(on));
}

/// Toggle "USB keyboard and mouse shared by desktop sessions" (Windows host).
pub(crate) fn set_usb_keyboard_mouse(hub: &StatusHub, on: bool) {
    hub.send_modify(|s| s.host.usb_keyboard_mouse = Some(on));
}

/// Remote terminal host surface (host engine omitted in controller builds).
pub mod terminal {
    use std::sync::{Arc, LazyLock};

    use crate::status::StatusHub;

    /// Inert local terminal handle.
    pub struct TermHost;

    impl TermHost {
        pub fn terminate(&self, _number: u32) {}
    }

    /// Returns the process-wide inert terminal handle.
    pub fn host() -> Arc<TermHost> {
        static HOST: LazyLock<Arc<TermHost>> = LazyLock::new(|| Arc::new(TermHost));
        HOST.clone()
    }

    /// Persists/sets whether remote terminals are allowed (inert).
    pub(crate) fn save_allowed(hub: &StatusHub, on: bool) {
        hub.send_modify(|s| s.host.remote_terminal = Some(on));
    }

    pub fn allowed() -> bool {
        true
    }

    pub fn set_allowed(_on: bool) {}

    pub fn kill_all() {}

    /// Chunk shape returned by the local terminal reader (command disabled in controller builds).
    #[derive(serde::Serialize, serde::Deserialize)]
    pub(crate) struct TerminalChunk {
        pub size: rete_proto::terminal::TermSize,
        pub offset: u64,
        pub data: String,
        pub more: bool,
    }

    pub(crate) fn read(_number: u32, _offset: u64) -> Option<TerminalChunk> {
        None
    }
}

/// Capture host surface (host capture engine omitted in controller builds).
pub mod capture {
    pub fn ignore_gpu_preference() {}

    pub mod window {
        pub fn supported() -> bool {
            false
        }
    }
}

/// Session ending surface (host session lifecycle omitted).
pub mod ending {
    pub fn lock_on_end() -> bool {
        false
    }

    pub fn set_lock_on_end(_on: bool) {}

    pub fn shutdown() {}
}

/// Microphone host surface (host mic injection omitted in controller builds).
pub mod mic {
    use anyhow::Result;

    pub fn cleanup_stale() -> Result<()> {
        Ok(())
    }

    pub fn shutdown() -> Result<()> {
        Ok(())
    }
}

/// Virtual display host surface (host-only virtual displays; macOS metal decode
/// keeps its own `crate::metal` module).
pub mod virtual_display {
        pub fn available() -> bool {
        false
    }

    pub fn recover() {}

    pub fn shutdown() {}

    #[cfg(target_os = "macos")]
    pub fn cli() -> Option<i32> {
        None
    }

    pub mod saver {
        pub fn supported() -> bool {
            false
        }

        pub fn has_image() -> bool {
            false
        }
    }

    pub mod gpu {
        use anyhow::Result;
        use crate::status::StatusHub;

        pub fn names() -> Result<Vec<String>> {
            Ok(Vec::new())
        }

        pub fn set(_hub: &StatusHub, _gpu: String) {}

        #[cfg(windows)]
        pub fn preference() -> String {
            String::new()
        }
    }

    pub mod settings {
        use serde::{Deserialize, Serialize};

        use crate::config::PrivacyPolicy;
        use crate::status::{PrivacySettings, StatusHub};

        #[derive(Clone, Serialize, Deserialize)]
        #[serde(rename_all = "camelCase")]
        pub(crate) enum Change {
            Policy(PrivacyPolicy),
            #[cfg(windows)]
            Saver(bool),
            #[cfg(windows)]
            SaverUsb(bool),
            #[cfg(windows)]
            Image(Option<String>),
        }

        impl std::fmt::Debug for Change {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                match self {
                    Self::Policy(policy) => write!(f, "Policy({policy:?})"),
                    #[cfg(windows)]
                    Self::Saver(on) => write!(f, "Saver({on})"),
                    #[cfg(windows)]
                    Self::SaverUsb(on) => write!(f, "SaverUsb({on})"),
                    #[cfg(windows)]
                    Self::Image(data) => write!(f, "Image({})", data.is_some()),
                }
            }
        }

        pub(crate) fn current() -> PrivacySettings {
            PrivacySettings::default()
        }

        pub(crate) fn set(_hub: &StatusHub, change: Change) {
            #[cfg(any(windows, target_os = "macos"))]
            match change {
                Change::Policy(policy) => {
                    if let Err(e) = crate::config::save_privacy_policy(policy) {
                        tracing::warn!("can't save the privacy policy: {e:#}");
                    }
                }
                #[cfg(windows)]
                _ => {}
            }
            #[cfg(not(any(windows, target_os = "macos")))]
            let _ = change;
        }
    }
}

/// macOS host permission surface (host capture/mic permission polling omitted).
#[cfg(target_os = "macos")]
pub mod macos {
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum PrivacyPane {
        ScreenRecording,
        Accessibility,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
    pub struct Permissions {
        pub screen: bool,
        pub input: bool,
    }

    #[derive(Default)]
    pub struct StartupPrompt;

    impl StartupPrompt {
        pub fn should_request_input(&mut self, _now: Permissions) -> bool {
            false
        }
    }

    pub fn permissions() -> Permissions {
        Permissions {
            screen: true,
            input: true,
        }
    }

    pub fn request_screen_then(work: impl FnOnce() + Send + 'static) {
        work();
    }

    pub fn request_input_if_needed() {}

    pub fn open_privacy_settings(_pane: PrivacyPane) {}
}

/// Wayland host surface (host desktop sharing omitted; controller UI only
/// queries whether a Wayland session is active).
#[cfg(target_os = "linux")]
pub mod wayland {
    pub fn active() -> bool {
        false
    }
}

/// Windows encoder host surface (host capture encoder omitted).
#[cfg(windows)]
pub mod encoder {
    pub fn windows_to_go() -> bool {
        false
    }
}

/// Linux X11 host helper surface used by the controller pointer/clipboard code.
#[cfg(target_os = "linux")]
pub mod x11 {
    use anyhow::{Context, Result, bail};
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{ConnectionExt as _, Screen, Window};
    use x11rb::rust_connection::RustConnection;

    pub struct X11 {
        pub conn: RustConnection,
        screen: usize,
    }

    impl X11 {
        pub fn connect() -> Result<Self> {
            match x11rb::connect(None) {
                Ok((conn, screen)) => Ok(Self { conn, screen }),
                Err(e) => {
                    let why = if std::env::var_os("DISPLAY").is_none() {
                        "DISPLAY is not set".to_string()
                    } else {
                        e.to_string()
                    };
                    bail!("can't connect to the X11 display server ({why})")
                }
            }
        }

        pub fn screen(&self) -> &Screen {
            &self.conn.setup().roots[self.screen]
        }

        pub fn root(&self) -> Window {
            self.screen().root
        }

        pub fn sync(&self) -> Result<()> {
            self.conn
                .get_input_focus()
                .context("can't sync X11")?
                .reply()
                .context("can't sync X11")?;
            Ok(())
        }
    }
}

/// Camera host surface used by the controller console's screen-camera toggle.
#[cfg(any(windows, target_os = "linux"))]
pub mod camera {
    use rete_proto::session::CameraState;
    use bytes::Bytes;

    pub(crate) const SUPPORTED: bool = false;

    pub struct Camera {
        pub generation: u32,
    }

    impl Camera {
        pub fn screen(_w: u16, _h: u16) -> Result<Self, CameraState> {
            Err(CameraState::Unsupported)
        }

        pub fn push(&self, _data: Bytes) {}

        pub async fn changed(&mut self) -> CameraState {
            std::future::pending().await
        }
    }
}
