use std::fmt;

use rete_link::ServerState;
use serde::{Deserialize, Serialize};

use super::HostStatus;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum LockOnEndRule {
    Fixed { on: bool, reason: String },
    Conflict,
    Unavailable,
}

impl fmt::Debug for LockOnEndRule {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Fixed { on, .. } => f.debug_struct("Fixed").field("on", on).finish(),
            Self::Conflict => f.write_str("Conflict"),
            Self::Unavailable => f.write_str("Unavailable"),
        }
    }
}

impl Default for HostStatus {
    fn default() -> Self {
        Self {
            server: ServerState::Connecting,
            code: None,
            controllers: Vec::new(),
            pairing: None,
            pairing_locked: false,
            paired: 0,
            lock_on_end: None,
            lock_on_end_rule: None,
            prevent_sleep: None,
            remote_terminal: None,
            view_only: None,
            terminals: Vec::new(),
            usb_keyboard_mouse: None,
            virtual_display_gpu: None,
            privacy_settings: None,
        }
    }
}
