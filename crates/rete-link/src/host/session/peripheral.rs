//! Host-side peripheral approval lifecycle and real occupancy reporting.
//!
//! Reuses the frozen approval/refusal channel for `media.mic`, `media.camera`,
//! and `input.gamepad` requests while keeping the approval and occupancy
//! notice namespaces separate (see `crate::peripheral`).

use super::*;
use crate::peripheral::{
    APPROVAL_STATE_APPROVED, APPROVAL_STATE_DENIED, APPROVAL_STATE_PENDING, PERIPHERAL_CAMERA,
    PERIPHERAL_GAMEPAD, PERIPHERAL_MIC, PeripheralOccupancy, next_generation, occupancy_notice,
};

/// Pending camera request waiting for an approval decision.
struct PendingCamera {
    request_id: [u8; 16],
    generation: u32,
}

/// Pending gamepad approval with the events held until the host allows them.
struct PendingGamepad {
    request_id: [u8; 16],
    events: Vec<InputEvent>,
}

/// Per-module occupancy notice generation and last published value.
#[derive(Default)]
struct OccupancyNoticeState {
    last: Option<PeripheralOccupancy>,
    generation: u16,
}

impl OccupancyNoticeState {
    fn publish(&mut self, out: &Outbox, module: &str, occupancy: PeripheralOccupancy) {
        if self.last == Some(occupancy) {
            return;
        }
        // Default controller state is free; stay silent until something real is
        // observed or a previously occupied device returns.
        if self.last.is_none() && occupancy == PeripheralOccupancy::Free {
            self.last = Some(PeripheralOccupancy::Free);
            return;
        }
        let generation = next_generation(self.generation);
        if let Some(notice) = occupancy_notice(module, generation, occupancy)
            && out.send(&HostMsg::ApprovalNotice(notice)).is_ok()
        {
            self.generation = generation;
            self.last = Some(occupancy);
        }
    }
}

#[derive(Default)]
pub(super) struct PeripheralLifecycle {
    camera_pending: Option<PendingCamera>,
    camera_forwarded: Option<u32>,
    /// Last active camera approval notice `(request_id, generation)`.
    camera_notice: Option<([u8; 16], u16)>,
    gamepad_pending: Option<PendingGamepad>,
    gamepad_approved: bool,
    /// Last active gamepad approval notice `(request_id, generation)`.
    gamepad_notice: Option<([u8; 16], u16)>,
    mic_occupancy: OccupancyNoticeState,
    camera_occupancy: OccupancyNoticeState,
    gamepad_occupancy: OccupancyNoticeState,
    privacy_revoked: bool,
}

fn notice_generation(notice: Option<([u8; 16], u16)>, request_id: [u8; 16]) -> u16 {
    notice
        .and_then(|(id, generation)| (id == request_id).then_some(generation))
        .map(next_generation)
        .unwrap_or(1)
}

fn approve_and_store(
    notice: &mut Option<([u8; 16], u16)>,
    request_id: [u8; 16],
) -> u16 {
    let generation = notice_generation(*notice, request_id);
    *notice = Some((request_id, generation));
    generation
}

fn close_pending_notice(
    notice: &mut Option<([u8; 16], u16)>,
    request_id: [u8; 16],
    out: &Outbox,
    module: &str,
    state: u8,
) {
    let generation = notice_generation(*notice, request_id);
    send_approval_notice(out, module, 0, 0, request_id, generation, state);
    *notice = None;
}

fn current_decision(
    module: &str,
    session_id: u64,
    snapshots: &mut SnapshotSupervisor,
    module_decision: &(dyn Fn(u64, &str) -> Decision + Sync),
) -> Decision {
    if let Some(decision) = snapshots.decision(module).cloned() {
        return decision;
    }
    let decision = module_decision(session_id, module);
    if !matches!(decision, Decision::Deny { .. }) {
        snapshots.capture(ModuleKey::module(module), decision.clone(), unix_now());
    }
    decision
}

impl PeripheralLifecycle {
    pub(super) fn new() -> Self {
        Self::default()
    }

    pub(super) fn privacy_revoked(&self) -> bool {
        self.privacy_revoked
    }

    pub(super) fn set_privacy_revoked(&mut self, revoked: bool) {
        self.privacy_revoked = revoked;
    }

    /// Publishes real occupancy for all peripheral modules.
    pub(super) fn sync_occupancy<P: Platform>(
        &mut self,
        out: &Outbox,
        platform: &P,
        mic: &MicSession,
        exclusive: &ExclusiveModuleArbiter,
        session_id: u64,
    ) {
        let mic_occupancy = if mic.active || mic.lease.is_some() {
            PeripheralOccupancy::InUse
        } else if exclusive
            .holder(PERIPHERAL_MIC)
            .is_some_and(|holder| holder.session_id != session_id)
        {
            PeripheralOccupancy::Busy
        } else {
            PeripheralOccupancy::Free
        };
        self.mic_occupancy
            .publish(out, PERIPHERAL_MIC, mic_occupancy);
        self.camera_occupancy.publish(
            out,
            PERIPHERAL_CAMERA,
            platform.peripheral_occupancy(PERIPHERAL_CAMERA),
        );
        self.gamepad_occupancy.publish(
            out,
            PERIPHERAL_GAMEPAD,
            platform.peripheral_occupancy(PERIPHERAL_GAMEPAD),
        );
    }

    /// Releases the camera state when the platform reports the device is no
    /// longer held (failure, return, or another session becoming busy).
    pub(super) fn reconcile_platform<P: Platform>(
        &mut self,
        out: &Outbox,
        platform: &P,
        snapshots: &mut SnapshotSupervisor,
    ) {
        if self.camera_forwarded.is_none() {
            return;
        }
        let occupancy = platform.peripheral_occupancy(PERIPHERAL_CAMERA);
        if occupancy == PeripheralOccupancy::InUse {
            return;
        }
        self.camera_forwarded = None;
        snapshots.release(PERIPHERAL_CAMERA, 0);
        if occupancy == PeripheralOccupancy::Busy {
            if let Some((request_id, generation)) = self.camera_notice.take() {
                send_approval_notice(
                    out,
                    PERIPHERAL_CAMERA,
                    0,
                    0,
                    request_id,
                    next_generation(generation),
                    APPROVAL_STATE_DENIED,
                );
            }
            send_module_refusal(
                out,
                PERIPHERAL_CAMERA,
                0,
                0,
                ReasonCode::ModuleBusy,
            );
        }
    }

    /// Handles a controller camera request through the approval lifecycle.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn handle_camera<P: Platform>(
        &mut self,
        out: &Outbox,
        platform: &mut P,
        snapshots: &mut SnapshotSupervisor,
        session_id: u64,
        generation: u32,
        effective_mode: SessionMode,
        enforcer: &SessionModeEnforcer,
        module_decision: &(dyn Fn(u64, &str) -> Decision + Sync),
    ) -> Result<()> {
        if generation == 0 {
            let had_pending = self.camera_pending.take();
            let mode_allowed = enforcer.module_allowed(PERIPHERAL_CAMERA, effective_mode, None);
            if let Some(pending) = had_pending {
                close_pending_notice(
                    &mut self.camera_notice,
                    pending.request_id,
                    out,
                    PERIPHERAL_CAMERA,
                    APPROVAL_STATE_DENIED,
                );
                snapshots.release(PERIPHERAL_CAMERA, 0);
            }
            if !mode_allowed {
                send_module_refusal(
                    out,
                    PERIPHERAL_CAMERA,
                    0,
                    0,
                    ReasonCode::SessionModeForbidden,
                );
                return Ok(());
            }
            self.camera_forwarded = None;
            // Normal stop keeps the approval state; occupancy becomes free.
            self.camera_notice = None;
            platform.request(Request::Camera(0)).await?;
            snapshots.release(PERIPHERAL_CAMERA, 0);
            return Ok(());
        }
        if !enforcer.module_allowed(PERIPHERAL_CAMERA, effective_mode, None) {
            if let Some(pending) = self.camera_pending.take() {
                close_pending_notice(
                    &mut self.camera_notice,
                    pending.request_id,
                    out,
                    PERIPHERAL_CAMERA,
                    APPROVAL_STATE_DENIED,
                );
                snapshots.release(PERIPHERAL_CAMERA, 0);
            }
            send_module_refusal(
                out,
                PERIPHERAL_CAMERA,
                0,
                0,
                ReasonCode::SessionModeForbidden,
            );
            return Ok(());
        }
        if let Some(reason) = snapshots.blocked_reason(PERIPHERAL_CAMERA) {
            if let Some(pending) = self.camera_pending.take() {
                close_pending_notice(
                    &mut self.camera_notice,
                    pending.request_id,
                    out,
                    PERIPHERAL_CAMERA,
                    APPROVAL_STATE_DENIED,
                );
                snapshots.release(PERIPHERAL_CAMERA, 0);
            }
            send_module_refusal(out, PERIPHERAL_CAMERA, 0, 0, reason);
            return Ok(());
        }
        if platform.privacy_revokes_peripherals() {
            if let Some(pending) = self.camera_pending.take() {
                close_pending_notice(
                    &mut self.camera_notice,
                    pending.request_id,
                    out,
                    PERIPHERAL_CAMERA,
                    APPROVAL_STATE_DENIED,
                );
                snapshots.release(PERIPHERAL_CAMERA, 0);
            }
            send_module_refusal(out, PERIPHERAL_CAMERA, 0, 0, ReasonCode::PolicyDenied);
            return Ok(());
        }
        let decision = current_decision(
            PERIPHERAL_CAMERA,
            session_id,
            snapshots,
            module_decision,
        );
        match decision {
            Decision::Pending { .. } => {
                if let Some(pending) = &self.camera_pending {
                    if pending.generation == generation {
                        return Ok(());
                    }
                    let old = self.camera_pending.take().unwrap();
                    close_pending_notice(
                        &mut self.camera_notice,
                        old.request_id,
                        out,
                        PERIPHERAL_CAMERA,
                        APPROVAL_STATE_DENIED,
                    );
                }
                let request_id = fresh_request_id();
                self.camera_pending = Some(PendingCamera {
                    request_id,
                    generation,
                });
                self.camera_notice = Some((request_id, 1));
                send_approval_notice(
                    out,
                    PERIPHERAL_CAMERA,
                    0,
                    0,
                    request_id,
                    1,
                    APPROVAL_STATE_PENDING,
                );
            }
            Decision::Allow { .. } => {
                let pending = self.camera_pending.take();
                let request_id = pending
                    .as_ref()
                    .map(|pending| pending.request_id)
                    .unwrap_or_else(fresh_request_id);
                let notice_generation = approve_and_store(&mut self.camera_notice, request_id);
                platform.request(Request::Camera(generation)).await?;
                if platform.peripheral_occupancy(PERIPHERAL_CAMERA)
                    == PeripheralOccupancy::Busy
                {
                    self.camera_notice = Some((request_id, notice_generation));
                    close_pending_notice(
                        &mut self.camera_notice,
                        request_id,
                        out,
                        PERIPHERAL_CAMERA,
                        APPROVAL_STATE_DENIED,
                    );
                    snapshots.release(PERIPHERAL_CAMERA, 0);
                    send_module_refusal(
                        out,
                        PERIPHERAL_CAMERA,
                        0,
                        0,
                        ReasonCode::ModuleBusy,
                    );
                    return Ok(());
                }
                self.camera_forwarded = Some(generation);
                self.camera_notice = Some((request_id, notice_generation));
                send_approval_notice(
                    out,
                    PERIPHERAL_CAMERA,
                    0,
                    0,
                    request_id,
                    notice_generation,
                    APPROVAL_STATE_APPROVED,
                );
            }
            Decision::Deny { reason } => {
                if let Some(pending) = self.camera_pending.take() {
                    close_pending_notice(
                        &mut self.camera_notice,
                        pending.request_id,
                        out,
                        PERIPHERAL_CAMERA,
                        APPROVAL_STATE_DENIED,
                    );
                    snapshots.release(PERIPHERAL_CAMERA, 0);
                }
                send_module_refusal(out, PERIPHERAL_CAMERA, 0, 0, reason);
            }
        }
        Ok(())
    }

    /// Promotes a pending camera request after a verified Allow signal.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn start_pending_camera_after_approval<P: Platform>(
        &mut self,
        out: &Outbox,
        platform: &mut P,
        snapshots: &mut SnapshotSupervisor,
        effective_mode: SessionMode,
        enforcer: &SessionModeEnforcer,
    ) -> Result<()> {
        let Some(pending) = self.camera_pending.as_ref() else {
            return Ok(());
        };
        let (request_id, generation) = (pending.request_id, pending.generation);
        if !matches!(
            snapshots.decision(PERIPHERAL_CAMERA),
            Some(Decision::Allow { .. })
        ) {
            return Ok(());
        }
        self.camera_pending = None;
        let denial = if !enforcer.module_allowed(PERIPHERAL_CAMERA, effective_mode, None) {
            Some(ReasonCode::SessionModeForbidden)
        } else if platform.privacy_revokes_peripherals() {
            Some(ReasonCode::PolicyDenied)
        } else {
            snapshots.blocked_reason(PERIPHERAL_CAMERA)
        };
        if let Some(reason) = denial {
            close_pending_notice(
                &mut self.camera_notice,
                request_id,
                out,
                PERIPHERAL_CAMERA,
                APPROVAL_STATE_DENIED,
            );
            snapshots.release(PERIPHERAL_CAMERA, 0);
            send_module_refusal(out, PERIPHERAL_CAMERA, 0, 0, reason);
            return Ok(());
        }
        let notice_generation = approve_and_store(&mut self.camera_notice, request_id);
        platform.request(Request::Camera(generation)).await?;
        if platform.peripheral_occupancy(PERIPHERAL_CAMERA) == PeripheralOccupancy::Busy {
            self.camera_notice = Some((request_id, notice_generation));
            close_pending_notice(
                &mut self.camera_notice,
                request_id,
                out,
                PERIPHERAL_CAMERA,
                APPROVAL_STATE_DENIED,
            );
            snapshots.release(PERIPHERAL_CAMERA, 0);
            send_module_refusal(out, PERIPHERAL_CAMERA, 0, 0, ReasonCode::ModuleBusy);
            return Ok(());
        }
        self.camera_forwarded = Some(generation);
        self.camera_notice = Some((request_id, notice_generation));
        send_approval_notice(
            out,
            PERIPHERAL_CAMERA,
            0,
            0,
            request_id,
            notice_generation,
            APPROVAL_STATE_APPROVED,
        );
        Ok(())
    }

    /// Handles forwarded controller input carrying gamepad events.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn handle_gamepad_events<P: Platform>(
        &mut self,
        out: &Outbox,
        platform: &mut P,
        snapshots: &mut SnapshotSupervisor,
        session_id: u64,
        events: Vec<InputEvent>,
        effective_mode: SessionMode,
        enforcer: &SessionModeEnforcer,
        module_decision: &(dyn Fn(u64, &str) -> Decision + Sync),
    ) -> Result<()> {
        if events.is_empty() {
            return Ok(());
        }
        if !enforcer.module_allowed(PERIPHERAL_GAMEPAD, effective_mode, None) {
            self.revoke_gamepad(
                out,
                platform,
                snapshots,
                ReasonCode::SessionModeForbidden,
                true,
            )
            .await?;
            return Ok(());
        }
        if let Some(reason) = snapshots.blocked_reason(PERIPHERAL_GAMEPAD) {
            self.revoke_gamepad(out, platform, snapshots, reason, true)
                .await?;
            return Ok(());
        }
        if platform.privacy_revokes_peripherals() {
            self.revoke_gamepad(out, platform, snapshots, ReasonCode::PolicyDenied, true)
                .await?;
            return Ok(());
        }
        let decision = current_decision(PERIPHERAL_GAMEPAD, session_id, snapshots, module_decision);
        match decision {
            Decision::Pending { .. } => {
                if let Some(pending) = self.gamepad_pending.as_mut() {
                    pending.events.extend(events);
                    if pending.events.len() > 64 {
                        let drop = pending.events.len() - 64;
                        pending.events.drain(..drop);
                    }
                } else {
                    let request_id = fresh_request_id();
                    self.gamepad_pending = Some(PendingGamepad {
                        request_id,
                        events,
                    });
                    self.gamepad_notice = Some((request_id, 1));
                    send_approval_notice(
                        out,
                        PERIPHERAL_GAMEPAD,
                        0,
                        0,
                        request_id,
                        1,
                        APPROVAL_STATE_PENDING,
                    );
                }
            }
            Decision::Allow { .. } => {
                let pending = self.gamepad_pending.take();
                let request_id = pending
                    .as_ref()
                    .map(|pending| pending.request_id)
                    .unwrap_or_else(fresh_request_id);
                let notice_generation = approve_and_store(&mut self.gamepad_notice, request_id);
                let mut batch = pending.map(|pending| pending.events).unwrap_or_default();
                batch.extend(events);
                if !batch.is_empty() {
                    platform.request(Request::Input(batch)).await?;
                }
                self.gamepad_approved = true;
                self.gamepad_notice = Some((request_id, notice_generation));
                send_approval_notice(
                    out,
                    PERIPHERAL_GAMEPAD,
                    0,
                    0,
                    request_id,
                    notice_generation,
                    APPROVAL_STATE_APPROVED,
                );
            }
            Decision::Deny { reason } => {
                self.revoke_gamepad(out, platform, snapshots, reason, true)
                    .await?;
            }
        }
        Ok(())
    }

    /// Promotes a pending gamepad request after a verified Allow signal.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn start_pending_gamepad_after_approval<P: Platform>(
        &mut self,
        out: &Outbox,
        platform: &mut P,
        snapshots: &mut SnapshotSupervisor,
        effective_mode: SessionMode,
        enforcer: &SessionModeEnforcer,
    ) -> Result<()> {
        if self.gamepad_pending.is_none() {
            return Ok(());
        }
        if !matches!(
            snapshots.decision(PERIPHERAL_GAMEPAD),
            Some(Decision::Allow { .. })
        ) {
            return Ok(());
        }
        let pending = self.gamepad_pending.take().unwrap();
        let request_id = pending.request_id;
        let denial = if !enforcer.module_allowed(PERIPHERAL_GAMEPAD, effective_mode, None) {
            Some(ReasonCode::SessionModeForbidden)
        } else if platform.privacy_revokes_peripherals() {
            Some(ReasonCode::PolicyDenied)
        } else {
            snapshots.blocked_reason(PERIPHERAL_GAMEPAD)
        };
        if let Some(reason) = denial {
            close_pending_notice(
                &mut self.gamepad_notice,
                request_id,
                out,
                PERIPHERAL_GAMEPAD,
                APPROVAL_STATE_DENIED,
            );
            snapshots.release(PERIPHERAL_GAMEPAD, 0);
            send_module_refusal(out, PERIPHERAL_GAMEPAD, 0, 0, reason);
            return Ok(());
        }
        let notice_generation = approve_and_store(&mut self.gamepad_notice, request_id);
        if !pending.events.is_empty() {
            platform.request(Request::Input(pending.events)).await?;
        }
        self.gamepad_approved = true;
        self.gamepad_notice = Some((request_id, notice_generation));
        send_approval_notice(
            out,
            PERIPHERAL_GAMEPAD,
            0,
            0,
            request_id,
            notice_generation,
            APPROVAL_STATE_APPROVED,
        );
        Ok(())
    }

    /// Cancels a pending gamepad request when the controller releases input.
    pub(super) fn cancel_pending_gamepad_on_release(
        &mut self,
        out: &Outbox,
        snapshots: &mut SnapshotSupervisor,
    ) {
        if let Some(pending) = self.gamepad_pending.take() {
            close_pending_notice(
                &mut self.gamepad_notice,
                pending.request_id,
                out,
                PERIPHERAL_GAMEPAD,
                APPROVAL_STATE_DENIED,
            );
            snapshots.release(PERIPHERAL_GAMEPAD, 0);
        }
    }

    async fn revoke_gamepad<P: Platform>(
        &mut self,
        out: &Outbox,
        platform: &mut P,
        snapshots: &mut SnapshotSupervisor,
        reason: ReasonCode,
        refuse: bool,
    ) -> Result<()> {
        let had_state = self.gamepad_pending.is_some()
            || self.gamepad_approved
            || self.gamepad_notice.is_some();
        if let Some(pending) = self.gamepad_pending.take() {
            close_pending_notice(
                &mut self.gamepad_notice,
                pending.request_id,
                out,
                PERIPHERAL_GAMEPAD,
                APPROVAL_STATE_DENIED,
            );
        }
        if let Some((request_id, generation)) = self.gamepad_notice.take() {
            send_approval_notice(
                out,
                PERIPHERAL_GAMEPAD,
                0,
                0,
                request_id,
                next_generation(generation),
                APPROVAL_STATE_DENIED,
            );
        }
        if self.gamepad_approved {
            self.gamepad_approved = false;
            platform
                .request(Request::Input(vec![InputEvent::ReleaseAll]))
                .await?;
        }
        if had_state {
            snapshots.release(PERIPHERAL_GAMEPAD, 0);
        }
        if refuse {
            send_module_refusal(out, PERIPHERAL_GAMEPAD, 0, 0, reason);
        }
        Ok(())
    }

    /// Terminates an active/pending camera module after a snapshot exception.
    pub(super) async fn terminate_camera<P: Platform>(
        &mut self,
        out: &Outbox,
        platform: &mut P,
        snapshots: &mut SnapshotSupervisor,
        state: u8,
    ) -> Result<()> {
        if let Some(pending) = self.camera_pending.take() {
            close_pending_notice(
                &mut self.camera_notice,
                pending.request_id,
                out,
                PERIPHERAL_CAMERA,
                state,
            );
        } else if let Some((request_id, generation)) = self.camera_notice.take() {
            send_approval_notice(
                out,
                PERIPHERAL_CAMERA,
                0,
                0,
                request_id,
                next_generation(generation),
                state,
            );
        }
        if self.camera_forwarded.take().is_some() {
            platform.request(Request::Camera(0)).await?;
        }
        snapshots.release(PERIPHERAL_CAMERA, 0);
        Ok(())
    }

    /// Terminates an active/pending gamepad module after a snapshot exception.
    pub(super) async fn terminate_gamepad<P: Platform>(
        &mut self,
        out: &Outbox,
        platform: &mut P,
        snapshots: &mut SnapshotSupervisor,
        state: u8,
    ) -> Result<()> {
        if let Some(pending) = self.gamepad_pending.take() {
            close_pending_notice(
                &mut self.gamepad_notice,
                pending.request_id,
                out,
                PERIPHERAL_GAMEPAD,
                state,
            );
        } else if let Some((request_id, generation)) = self.gamepad_notice.take() {
            send_approval_notice(
                out,
                PERIPHERAL_GAMEPAD,
                0,
                0,
                request_id,
                next_generation(generation),
                state,
            );
        }
        if self.gamepad_approved {
            self.gamepad_approved = false;
            platform
                .request(Request::Input(vec![InputEvent::ReleaseAll]))
                .await?;
        }
        snapshots.release(PERIPHERAL_GAMEPAD, 0);
        Ok(())
    }

    /// Revokes all peripheral approvals and returns/cleans up devices.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn revoke_all<P: Platform>(
        &mut self,
        out: &Outbox,
        platform: &mut P,
        incoming: &ControllerReceiver,
        snapshots: &mut SnapshotSupervisor,
        mic: &mut MicSession,
        reason: ReasonCode,
    ) -> Result<()> {
        let mic_active = mic.pending.is_some()
            || mic.notice.is_some()
            || mic.active
            || mic.authority.is_some()
            || mic.lease.is_some();
        if mic_active {
            if let Some(request_id) = mic.pending.take() {
                let generation = notice_generation(mic.notice, request_id);
                send_approval_notice(
                    out,
                    PERIPHERAL_MIC,
                    0,
                    0,
                    request_id,
                    generation,
                    APPROVAL_STATE_DENIED,
                );
                mic.notice = None;
            } else if let Some((request_id, generation)) = mic.notice.take() {
                send_approval_notice(
                    out,
                    PERIPHERAL_MIC,
                    0,
                    0,
                    request_id,
                    next_generation(generation),
                    APPROVAL_STATE_DENIED,
                );
            }
            send_module_refusal(out, PERIPHERAL_MIC, 0, 0, reason);
            snapshots.release(PERIPHERAL_MIC, 0);
            mic.stop(platform, incoming).await?;
        }

        let camera_active = self.camera_pending.is_some()
            || self.camera_forwarded.is_some()
            || self.camera_notice.is_some();
        if camera_active {
            if let Some(pending) = self.camera_pending.take() {
                close_pending_notice(
                    &mut self.camera_notice,
                    pending.request_id,
                    out,
                    PERIPHERAL_CAMERA,
                    APPROVAL_STATE_DENIED,
                );
            } else if let Some((request_id, generation)) = self.camera_notice.take() {
                send_approval_notice(
                    out,
                    PERIPHERAL_CAMERA,
                    0,
                    0,
                    request_id,
                    next_generation(generation),
                    APPROVAL_STATE_DENIED,
                );
            }
            if self.camera_forwarded.take().is_some() {
                platform.request(Request::Camera(0)).await?;
            }
            snapshots.release(PERIPHERAL_CAMERA, 0);
            send_module_refusal(out, PERIPHERAL_CAMERA, 0, 0, reason);
        }

        let gamepad_active = self.gamepad_pending.is_some()
            || self.gamepad_approved
            || self.gamepad_notice.is_some();
        if gamepad_active {
            if let Some(pending) = self.gamepad_pending.take() {
                close_pending_notice(
                    &mut self.gamepad_notice,
                    pending.request_id,
                    out,
                    PERIPHERAL_GAMEPAD,
                    APPROVAL_STATE_DENIED,
                );
            } else if let Some((request_id, generation)) = self.gamepad_notice.take() {
                send_approval_notice(
                    out,
                    PERIPHERAL_GAMEPAD,
                    0,
                    0,
                    request_id,
                    next_generation(generation),
                    APPROVAL_STATE_DENIED,
                );
            }
            if self.gamepad_approved {
                self.gamepad_approved = false;
                platform
                    .request(Request::Input(vec![InputEvent::ReleaseAll]))
                    .await?;
            }
            snapshots.release(PERIPHERAL_GAMEPAD, 0);
            send_module_refusal(out, PERIPHERAL_GAMEPAD, 0, 0, reason);
        }
        Ok(())
    }

    /// Releases all peripheral resources and reports returned occupancy at
    /// session end.
    pub(super) async fn end_session<P: Platform>(
        &mut self,
        out: &Outbox,
        platform: &mut P,
        snapshots: &mut SnapshotSupervisor,
    ) -> Result<()> {
        if let Some(pending) = self.camera_pending.take() {
            close_pending_notice(
                &mut self.camera_notice,
                pending.request_id,
                out,
                PERIPHERAL_CAMERA,
                APPROVAL_STATE_DENIED,
            );
        }
        if self.camera_forwarded.take().is_some() {
            platform.request(Request::Camera(0)).await?;
        }
        snapshots.release(PERIPHERAL_CAMERA, 0);
        if let Some(pending) = self.gamepad_pending.take() {
            close_pending_notice(
                &mut self.gamepad_notice,
                pending.request_id,
                out,
                PERIPHERAL_GAMEPAD,
                APPROVAL_STATE_DENIED,
            );
        }
        if self.gamepad_approved {
            self.gamepad_approved = false;
            platform
                .request(Request::Input(vec![InputEvent::ReleaseAll]))
                .await?;
        }
        snapshots.release(PERIPHERAL_GAMEPAD, 0);
        self.camera_occupancy
            .publish(out, PERIPHERAL_CAMERA, PeripheralOccupancy::Free);
        self.gamepad_occupancy
            .publish(out, PERIPHERAL_GAMEPAD, PeripheralOccupancy::Free);
        self.mic_occupancy
            .publish(out, PERIPHERAL_MIC, PeripheralOccupancy::Free);
        Ok(())
    }
}

