//! Minimal `crate::winsvc` stand-in for the `profile-controller` build.
//!
//! `winsvc/` is the `host.winsvc` platform source path and the controller seed
//! excludes it. The Windows controller still compiles the shared lib/console/
//! clipboard glue that calls the service API; this stand-in reports no installed
//! service and makes every background-host operation a no-op.

#![allow(dead_code)]

use anyhow::Result;
use serde::{Deserialize, Serialize};
use tauri::async_runtime::JoinHandle;
use tokio::sync::oneshot;

use crate::host::virtual_display::settings::Change;
use crate::status::StatusHub;

/// Whether this process is the service-side host agent.
pub fn is_agent() -> bool {
    false
}

pub fn forget_installer_env() {}

pub fn cli() -> Option<i32> {
    None
}

pub fn installed_here() -> bool {
    false
}

pub fn service_present() -> bool {
    false
}

pub fn start() -> Result<()> {
    Ok(())
}

pub fn quit(on_stopped: impl FnOnce() + Send + 'static) {
    on_stopped();
}

pub fn watch_quit(_on_quit: impl FnOnce() + Send + 'static) {}

pub fn show_not_installed() {}

/// Current-user install helpers (no install exists in controller builds).
pub mod user {
    use anyhow::Result;

    pub fn installed_here() -> bool {
        false
    }

    pub fn choose_autostart(_on: bool) -> Result<()> {
        Ok(())
    }

    pub fn apply_autostart(_on: bool) -> Result<()> {
        Ok(())
    }

    pub fn step_aside() {}
}

/// Clipboard-file handoff between the tray and the service host (inert).
pub mod clip {
    use std::path::PathBuf;

    use rete_link::files::RemoteOffer;
    use tauri::async_runtime::JoinHandle;

    pub fn copied_files() -> Option<Result<Option<Vec<PathBuf>>, arboard::Error>> {
        None
    }

    pub fn place(_offer: RemoteOffer) {}

    pub fn withdraw(_key: u64) {}

    pub fn start_tray() -> JoinHandle<()> {
        tauri::async_runtime::spawn(async {})
    }
}

/// Tray <-> service pipe protocol (no service in controller builds).
pub mod ipc {
    use serde::{Deserialize, Serialize};
    use tokio::sync::{mpsc, oneshot};

    use crate::host::terminal::TerminalChunk;
    use crate::status::StatusHub;

    #[derive(Debug, Clone, Serialize, Deserialize)]
    #[serde(tag = "type", rename_all = "camelCase")]
    pub enum ToAgent {
        KickAll,
        NewCode,
        SetAutostart { on: bool },
        SaveDevices { devices: Vec<crate::devices::Device> },
        NewPairingCode,
        ForgetPaired,
        SaveControllerKey { key: String },
        SetLanguage { lang: crate::i18n::Lang },
        SetTheme { theme: crate::theme::Theme },
        SetPlayRemoteSound { on: bool },
        SetLockOnEnd { on: bool },
        SetRemoteTerminal { on: bool },
        SetViewOnly { on: bool },
        ReadTerminal { number: u32, offset: u64 },
        EndTerminal { number: u32 },
        SetUsbKeyboardMouse { on: bool },
        SetVirtualDisplayGpu { gpu: String },
        SetPrivacySettings { change: crate::host::virtual_display::settings::Change },
        SetUpdate {
            channel: crate::update::Channel,
            check: bool,
            #[serde(default)]
            proxy: Option<String>,
        },
        SetServer { server: String, fingerprint: String },
        SaveRelays { relays: Vec<crate::config::relays::Relay> },
        RememberRelay { server: String, fingerprint: [u8; 32] },
    }

    pub struct AgentLink {
        tx: mpsc::UnboundedSender<ToAgent>,
        reads: mpsc::Sender<(u32, u64, oneshot::Sender<Option<TerminalChunk>>)>,
        task: tauri::async_runtime::JoinHandle<()>,
    }

    impl AgentLink {
        pub fn start(_hub: StatusHub, _on_stopped: impl FnOnce() + Send + 'static) -> Self {
            let (tx, _rx) = mpsc::unbounded_channel();
            let (reads, _requests) = mpsc::channel(1);
            Self {
                tx,
                reads,
                task: tauri::async_runtime::spawn(async {}),
            }
        }

        pub fn send(&self, msg: ToAgent) {
            let _ = self.tx.send(msg);
        }

        /// Returns whether the language preference entered the local send queue.
        pub fn queue_language(&self, lang: crate::i18n::Lang) -> bool {
            self.tx.send(ToAgent::SetLanguage { lang }).is_ok()
        }

        pub fn read_terminal(
            &self,
            number: u32,
            offset: u64,
        ) -> oneshot::Receiver<Option<TerminalChunk>> {
            let (reply, rx) = oneshot::channel();
            let _ = self.reads.try_send((number, offset, reply));
            rx
        }
    }

    impl Drop for AgentLink {
        fn drop(&mut self) {
            self.task.abort();
        }
    }
}
