//! Shared wire mapping for real peripheral approval and occupancy state.
//!
//! The peripheral modules (`media.mic`, `media.camera`, `input.gamepad`) reuse
//! the frozen `HostMsg::ApprovalNotice` payload instead of adding new message
//! variants or changing field numbers:
//!
//! * Approval lifecycle notices use a fresh non-zero `request_id` per request,
//!   `subsession_id = 0`, `terminal_id = 0`, and the frozen states
//!   `0 = pending`, `1 = approved`, `2 = denied/revoked`, `3 = expired`.
//! * Occupancy/usage notices use one deterministic `request_id` per module
//!   (bytes `0..15` are `0x50`, the final byte selects the module) so they
//!   never collide with file-transfer (`0x46` prefix), capture
//!   (`RETE-CAP...`), terminal, or random approval request ids. For these
//!   notices the `state` byte reports real device occupancy:
//!   `0 = returned/free`, `1 = in use by this session`, `2 = busy (another
//!   session holds the device)`, `3 = device failed/returned`.
//!
//! `HostMsg::ModuleRefusal` carries the concrete refusal reason (including
//! `module_busy`) alongside the same extension id. `HostMsg::ApprovalCancel`
//! cancels a pending peripheral request or withdraws an active microphone
//! approval; terminal notices (states 2/3) remain the final state for any
//! request, including stop, failure, release, and session end.

use rete_proto::session::{ApprovalCancel, ApprovalNotice};

/// Manifest module id for the controller microphone.
pub const PERIPHERAL_MIC: &str = "media.mic";
/// Manifest module id for the controller camera.
pub const PERIPHERAL_CAMERA: &str = "media.camera";
/// Manifest module id for controller gamepads.
pub const PERIPHERAL_GAMEPAD: &str = "input.gamepad";

/// All peripheral approval targets in stable UI order.
pub const PERIPHERAL_MODULES: [&str; 3] = [PERIPHERAL_MIC, PERIPHERAL_CAMERA, PERIPHERAL_GAMEPAD];

/// Frozen `ApprovalNotice.state` values for approval lifecycle notices.
pub const APPROVAL_STATE_PENDING: u8 = 0;
pub const APPROVAL_STATE_APPROVED: u8 = 1;
pub const APPROVAL_STATE_DENIED: u8 = 2;
pub const APPROVAL_STATE_EXPIRED: u8 = 3;

/// Occupancy notice `state` values (distinguished by the deterministic
/// occupancy `request_id`, never mixed with approval states on a request id).
pub const OCCUPANCY_STATE_FREE: u8 = 0;
pub const OCCUPANCY_STATE_IN_USE: u8 = 1;
pub const OCCUPANCY_STATE_BUSY: u8 = 2;
pub const OCCUPANCY_STATE_FAILED: u8 = 3;

/// Prefix byte repeated in the first 15 bytes of a deterministic occupancy
/// request id. File transfer notices use `0x46`; capture approvals use
/// `RETE-CAP...`.
const OCCUPANCY_REQUEST_PREFIX: u8 = 0x50;

/// Real device occupancy for one peripheral module.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PeripheralOccupancy {
    /// Not held by this session or another known session.
    #[default]
    Free,
    /// Held/used by this session.
    InUse,
    /// Held by another session (this session sees the device as busy).
    Busy,
}

impl PeripheralOccupancy {
    /// Wire `ApprovalNotice.state` used by deterministic occupancy notices.
    pub const fn wire_state(self) -> u8 {
        match self {
            PeripheralOccupancy::Free => OCCUPANCY_STATE_FREE,
            PeripheralOccupancy::InUse => OCCUPANCY_STATE_IN_USE,
            PeripheralOccupancy::Busy => OCCUPANCY_STATE_BUSY,
        }
    }

    /// Decodes an occupancy notice state into a real occupancy value.
    pub const fn from_wire_state(state: u8) -> Option<Self> {
        match state {
            OCCUPANCY_STATE_FREE | OCCUPANCY_STATE_FAILED => Some(PeripheralOccupancy::Free),
            OCCUPANCY_STATE_IN_USE => Some(PeripheralOccupancy::InUse),
            OCCUPANCY_STATE_BUSY => Some(PeripheralOccupancy::Busy),
            _ => None,
        }
    }

    /// Lowercase UI/event name (`free`, `self`, `other`).
    pub const fn event_name(self) -> &'static str {
        match self {
            PeripheralOccupancy::Free => "free",
            PeripheralOccupancy::InUse => "self",
            PeripheralOccupancy::Busy => "other",
        }
    }
}

/// Frozen extension id for one of the peripheral modules.
pub fn module_extension_id(module: &str) -> Option<u16> {
    match module {
        PERIPHERAL_MIC => Some(2),
        PERIPHERAL_CAMERA => Some(3),
        PERIPHERAL_GAMEPAD => Some(4),
        _ => None,
    }
}

/// Maps a frozen extension id back to its peripheral module id.
pub fn module_for_extension_id(extension_id: u16) -> Option<&'static str> {
    match extension_id {
        2 => Some(PERIPHERAL_MIC),
        3 => Some(PERIPHERAL_CAMERA),
        4 => Some(PERIPHERAL_GAMEPAD),
        _ => None,
    }
}

/// Deterministic request id used by occupancy notices for `module`.
pub fn occupancy_request_id(module: &str) -> Option<[u8; 16]> {
    let suffix = match module {
        PERIPHERAL_MIC => 0x01,
        PERIPHERAL_CAMERA => 0x02,
        PERIPHERAL_GAMEPAD => 0x03,
        _ => return None,
    };
    let mut id = [OCCUPANCY_REQUEST_PREFIX; 16];
    id[15] = suffix;
    Some(id)
}

/// True when `request_id` is the deterministic occupancy id for `module`.
pub fn is_occupancy_request_id(module: &str, request_id: &[u8; 16]) -> bool {
    occupancy_request_id(module).is_some_and(|id| id == *request_id)
}

/// True when `request_id` is a deterministic occupancy id for any peripheral.
pub fn is_any_occupancy_request_id(request_id: &[u8; 16]) -> bool {
    let suffix = request_id[15];
    request_id[..15]
        .iter()
        .all(|byte| *byte == OCCUPANCY_REQUEST_PREFIX)
        && matches!(suffix, 0x01..=0x03)
}

/// True when `request_id` belongs to the frozen file-transfer notice channel.
pub fn is_file_transfer_request_id(request_id: &[u8; 16]) -> bool {
    let last = request_id[15];
    request_id[..15].iter().all(|byte| *byte == 0x46) && matches!(last, 0x01 | 0x02)
}

/// True when `request_id` belongs to the reserved capture-approval channel.
pub fn is_capture_approval_request_id(request_id: &[u8; 16]) -> bool {
    request_id.starts_with(b"RETE-CAP")
}

/// True when `request_id` is reserved by a non-peripheral notice channel and
/// must be ignored by peripheral tracking even if the extension id matches.
pub fn is_foreign_request_id(request_id: &[u8; 16]) -> bool {
    is_file_transfer_request_id(request_id)
        || is_capture_approval_request_id(request_id)
        || is_any_occupancy_request_id(request_id)
}

/// Next non-zero approval generation value (0 is invalid on the wire).
pub fn next_generation(generation: u16) -> u16 {
    let next = generation.wrapping_add(1);
    if next == 0 { 1 } else { next }
}

/// Builds an approval lifecycle notice for a peripheral module.
pub fn approval_notice(
    module: &str,
    request_id: [u8; 16],
    generation: u16,
    state: u8,
) -> Option<ApprovalNotice> {
    Some(ApprovalNotice {
        request_id,
        extension_id: module_extension_id(module)?,
        subsession_id: 0,
        approval_generation: generation,
        terminal_id: 0,
        state,
    })
}

/// Builds an approval-cancel message for a pending or active peripheral
/// request. The wire type is frozen; `request_id = 0` would cancel every
/// pending request, so callers pass the concrete request id.
pub fn approval_cancel(module: &str, request_id: [u8; 16]) -> Option<ApprovalCancel> {
    Some(ApprovalCancel {
        request_id,
        extension_id: module_extension_id(module)?,
    })
}

/// Builds an occupancy notice for a peripheral module.
pub fn occupancy_notice(
    module: &str,
    generation: u16,
    occupancy: PeripheralOccupancy,
) -> Option<ApprovalNotice> {
    approval_notice(
        module,
        occupancy_request_id(module)?,
        generation,
        occupancy.wire_state(),
    )
}

/// Maps approval state names used by controller UI events.
pub const fn approval_event_name(state: u8) -> Option<&'static str> {
    match state {
        APPROVAL_STATE_PENDING => Some("pending"),
        APPROVAL_STATE_APPROVED => Some("approved"),
        APPROVAL_STATE_DENIED => Some("denied"),
        APPROVAL_STATE_EXPIRED => Some("expired"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn peripheral_request_ids_are_per_module_and_do_not_collide() {
        let mic = occupancy_request_id(PERIPHERAL_MIC).unwrap();
        let camera = occupancy_request_id(PERIPHERAL_CAMERA).unwrap();
        let gamepad = occupancy_request_id(PERIPHERAL_GAMEPAD).unwrap();
        assert_eq!(mic[..15], [0x50; 15]);
        assert_eq!(camera[..15], [0x50; 15]);
        assert_eq!(gamepad[..15], [0x50; 15]);
        assert_eq!((mic[15], camera[15], gamepad[15]), (1, 2, 3));
        assert_ne!(mic, [0x46; 16]);
        assert!(!mic.starts_with(b"RETE-CAP"));
        assert!(is_any_occupancy_request_id(&mic));
        assert!(is_occupancy_request_id(PERIPHERAL_MIC, &mic));
        assert!(!is_occupancy_request_id(PERIPHERAL_CAMERA, &mic));
        assert!(is_foreign_request_id(&mic));
        let mut file_transfer = [0x46; 16];
        file_transfer[15] = 1;
        assert!(is_file_transfer_request_id(&file_transfer));
        assert!(is_foreign_request_id(&file_transfer));
        assert_eq!(module_extension_id(PERIPHERAL_MIC), Some(2));
        assert_eq!(module_extension_id(PERIPHERAL_CAMERA), Some(3));
        assert_eq!(module_extension_id(PERIPHERAL_GAMEPAD), Some(4));
        assert_eq!(module_for_extension_id(4), Some(PERIPHERAL_GAMEPAD));
        assert_eq!(module_for_extension_id(12), None);
        assert_eq!(next_generation(0), 1);
        assert_eq!(next_generation(1), 2);
        assert_eq!(next_generation(u16::MAX), 1);
        let cancel = approval_cancel(PERIPHERAL_MIC, [5; 16]).unwrap();
        assert_eq!(cancel.extension_id, 2);
        assert_eq!(cancel.request_id, [5; 16]);
        assert!(approval_cancel("unknown", [5; 16]).is_none());
    }

    #[test]
    fn occupancy_notices_round_trip_state() {
        for (occupancy, wire) in [
            (PeripheralOccupancy::Free, 0u8),
            (PeripheralOccupancy::InUse, 1),
            (PeripheralOccupancy::Busy, 2),
        ] {
            let notice = occupancy_notice(PERIPHERAL_CAMERA, 3, occupancy).unwrap();
            assert_eq!(notice.request_id, occupancy_request_id(PERIPHERAL_CAMERA).unwrap());
            assert_eq!(notice.extension_id, 3);
            assert_eq!(notice.subsession_id, 0);
            assert_eq!(notice.terminal_id, 0);
            assert_eq!(notice.approval_generation, 3);
            assert_eq!(notice.state, wire);
            assert_eq!(PeripheralOccupancy::from_wire_state(notice.state), Some(occupancy));
        }
        assert_eq!(PeripheralOccupancy::from_wire_state(OCCUPANCY_STATE_FAILED), Some(PeripheralOccupancy::Free));
        assert_eq!(PeripheralOccupancy::from_wire_state(9), None);
    }
}
