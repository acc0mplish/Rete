//! Host-side peripheral approval lifecycle and real occupancy reporting.
//!
//! Reuses the frozen approval/refusal channel for `media.mic`, `media.camera`,
//! and `input.gamepad` requests while keeping the approval and occupancy
//! notice namespaces separate (see `crate::peripheral`).

use super::*;
use crate::peripheral::{
    APPROVAL_STATE_APPROVED, APPROVAL_STATE_DENIED, APPROVAL_STATE_PENDING, PERIPHERAL_CAMERA,
    PERIPHERAL_GAMEPAD, PERIPHERAL_MIC, PeripheralOccupancy, approval_cancel, next_generation,
    occupancy_notice,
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
    /// Computes the next occupancy notice, advancing the generation and last
    /// value even if the caller's queue send fails and retries later.
    fn next(&mut self, module: &str, occupancy: PeripheralOccupancy) -> Option<HostMsg> {
        if self.last == Some(occupancy) {
            return None;
        }
        // Default controller state is free; stay silent until something real is
        // observed or a previously occupied device returns.
        if self.last.is_none() && occupancy == PeripheralOccupancy::Free {
            self.last = Some(PeripheralOccupancy::Free);
            return None;
        }
        let generation = next_generation(self.generation);
        let notice = occupancy_notice(module, generation, occupancy)?;
        self.generation = generation;
        self.last = Some(occupancy);
        Some(HostMsg::ApprovalNotice(notice))
    }
}

fn approval_msg(
    module: &str,
    subsession_id: u32,
    terminal_id: u32,
    request_id: [u8; 16],
    generation: u16,
    state: u8,
) -> Option<HostMsg> {
    let extension_id = crate::peripheral::module_extension_id(module)?;
    Some(HostMsg::ApprovalNotice(rete_proto::session::ApprovalNotice {
        request_id,
        extension_id,
        subsession_id,
        approval_generation: generation,
        terminal_id,
        state,
    }))
}

fn cancel_msg(module: &str, request_id: [u8; 16]) -> Option<HostMsg> {
    approval_cancel(module, request_id).map(HostMsg::ApprovalCancel)
}

fn refusal_msg(
    module: &str,
    subsession_id: u32,
    terminal_id: u32,
    reason: ReasonCode,
) -> Option<HostMsg> {
    let extension_id = crate::peripheral::module_extension_id(module)?;
    Some(HostMsg::ModuleRefusal(ModuleRefusal {
        extension_id,
        subsession_id,
        terminal_id,
        reason: reason.as_u8(),
    }))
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
    /// True after the platform reported real self occupancy for gamepads.
    /// Avoids treating a platform's unsupported default Free as failure.
    gamepad_occupied: bool,
    privacy_revoked: bool,
    /// Best-effort approval/occupancy/terminal messages whose queue send was
    /// full. Retried in order on later loop turns; terminal revocations must
    /// never be dropped.
    pending_notices: Vec<HostMsg>,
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
    module: &str,
    state: u8,
) -> Option<HostMsg> {
    let generation = notice_generation(*notice, request_id);
    *notice = None;
    approval_msg(module, 0, 0, request_id, generation, state)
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

    fn queue_message(&mut self, out: &Outbox, message: HostMsg) {
        if self.pending_notices.is_empty() {
            match out.send(&message) {
                Ok(()) | Err(crate::host::SendError::Closed)
                | Err(crate::host::SendError::TooLarge) => {}
                Err(crate::host::SendError::Full) => self.pending_notices.push(message),
            }
        } else {
            self.pending_notices.push(message);
        }
    }

    fn queue_opt(&mut self, out: &Outbox, message: Option<HostMsg>) {
        if let Some(message) = message {
            self.queue_message(out, message);
        }
    }

    fn notify(
        &mut self,
        out: &Outbox,
        module: &str,
        request_id: [u8; 16],
        generation: u16,
        state: u8,
    ) {
        self.queue_opt(out, approval_msg(module, 0, 0, request_id, generation, state));
    }

    fn refuse(&mut self, out: &Outbox, module: &str, reason: ReasonCode) {
        self.queue_opt(out, refusal_msg(module, 0, 0, reason));
    }

    pub(super) fn retry_pending(&mut self, out: &Outbox) {
        while !self.pending_notices.is_empty() {
            let sent = out.send(&self.pending_notices[0]);
            match sent {
                Ok(()) | Err(crate::host::SendError::Closed)
                | Err(crate::host::SendError::TooLarge) => {
                    self.pending_notices.remove(0);
                }
                Err(crate::host::SendError::Full) => break,
            }
        }
    }

    fn publish_occupancy(
        &mut self,
        out: &Outbox,
        module: &str,
        occupancy: PeripheralOccupancy,
    ) {
        let message = if module == PERIPHERAL_MIC {
            self.mic_occupancy.next(PERIPHERAL_MIC, occupancy)
        } else if module == PERIPHERAL_CAMERA {
            self.camera_occupancy.next(PERIPHERAL_CAMERA, occupancy)
        } else if module == PERIPHERAL_GAMEPAD {
            self.gamepad_occupancy.next(PERIPHERAL_GAMEPAD, occupancy)
        } else {
            None
        };
        self.queue_opt(out, message);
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
        self.publish_occupancy(out, PERIPHERAL_MIC, mic_occupancy);
        self.publish_occupancy(
            out,
            PERIPHERAL_CAMERA,
            platform.peripheral_occupancy(PERIPHERAL_CAMERA),
        );
        let gamepad_occupancy = platform.peripheral_occupancy(PERIPHERAL_GAMEPAD);
        if gamepad_occupancy == PeripheralOccupancy::InUse {
            self.gamepad_occupied = true;
        }
        self.publish_occupancy(out, PERIPHERAL_GAMEPAD, gamepad_occupancy);
    }

    /// Closes pending and active camera approval state with a terminal notice.
    fn close_camera_notice(&mut self, out: &Outbox, state: u8) {
        if let Some(pending) = self.camera_pending.take() {
            if state == APPROVAL_STATE_DENIED {
                self.queue_opt(out, cancel_msg(PERIPHERAL_CAMERA, pending.request_id));
            }
            let message = close_pending_notice(
                &mut self.camera_notice,
                pending.request_id,
                PERIPHERAL_CAMERA,
                state,
            );
            self.queue_opt(out, message);
        }
        if let Some((request_id, generation)) = self.camera_notice.take() {
            self.notify(
                out,
                PERIPHERAL_CAMERA,
                request_id,
                next_generation(generation),
                state,
            );
        }
    }

    /// Stops a forwarded camera on the platform, ignoring cleanup errors so
    /// remaining modules can still be revoked.
    async fn stop_camera_platform<P: Platform>(&mut self, platform: &mut P) {
        if self.camera_forwarded.take().is_some()
            && let Err(e) = platform.request(Request::Camera(0)).await
        {
            warn!("can't release camera after peripheral stop: {e:#}");
        }
    }

    /// Refuses and revokes an active/pending camera request, stopping a
    /// forwarded camera so stale approval cannot keep the device open.
    async fn deny_camera<P: Platform>(
        &mut self,
        out: &Outbox,
        platform: &mut P,
        snapshots: &mut SnapshotSupervisor,
        reason: ReasonCode,
    ) -> Result<()> {
        let had_state = self.camera_pending.is_some()
            || self.camera_notice.is_some()
            || self.camera_forwarded.is_some();
        self.close_camera_notice(out, APPROVAL_STATE_DENIED);
        self.stop_camera_platform(platform).await;
        if had_state {
            snapshots.release(PERIPHERAL_CAMERA, 0);
        }
        self.refuse(out, PERIPHERAL_CAMERA, reason);
        Ok(())
    }

    /// Releases the camera state when the platform reports the device is no
    /// longer held (failure, return, or another session becoming busy).
    pub(super) fn reconcile_platform<P: Platform>(
        &mut self,
        out: &Outbox,
        platform: &P,
        snapshots: &mut SnapshotSupervisor,
    ) {
        if self.camera_forwarded.is_some() {
            let occupancy = platform.peripheral_occupancy(PERIPHERAL_CAMERA);
            if occupancy != PeripheralOccupancy::InUse {
                self.camera_forwarded = None;
                snapshots.release(PERIPHERAL_CAMERA, 0);
                if let Some((request_id, generation)) = self.camera_notice.take() {
                    self.notify(
                        out,
                        PERIPHERAL_CAMERA,
                        request_id,
                        next_generation(generation),
                        APPROVAL_STATE_DENIED,
                    );
                }
                if occupancy == PeripheralOccupancy::Busy {
                    self.refuse(out, PERIPHERAL_CAMERA, ReasonCode::ModuleBusy);
                }
            }
        }
        if self.gamepad_approved && self.gamepad_occupied {
            let occupancy = platform.peripheral_occupancy(PERIPHERAL_GAMEPAD);
            if occupancy != PeripheralOccupancy::InUse {
                self.gamepad_occupied = false;
                self.gamepad_approved = false;
                if let Some((request_id, generation)) = self.gamepad_notice.take() {
                    self.notify(
                        out,
                        PERIPHERAL_GAMEPAD,
                        request_id,
                        next_generation(generation),
                        APPROVAL_STATE_DENIED,
                    );
                }
                snapshots.release(PERIPHERAL_GAMEPAD, 0);
                if occupancy == PeripheralOccupancy::Busy {
                    self.refuse(out, PERIPHERAL_GAMEPAD, ReasonCode::ModuleBusy);
                }
            }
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
            let mode_allowed = enforcer.module_allowed(PERIPHERAL_CAMERA, effective_mode, None);
            self.close_camera_notice(out, APPROVAL_STATE_DENIED);
            self.camera_forwarded = None;
            snapshots.release(PERIPHERAL_CAMERA, 0);
            platform.request(Request::Camera(0)).await?;
            if !mode_allowed {
                self.refuse(out, PERIPHERAL_CAMERA, ReasonCode::SessionModeForbidden);
            }
            return Ok(());
        }
        if !enforcer.module_allowed(PERIPHERAL_CAMERA, effective_mode, None) {
            return self
                .deny_camera(
                    out,
                    platform,
                    snapshots,
                    ReasonCode::SessionModeForbidden,
                )
                .await;
        }
        if let Some(reason) = snapshots.blocked_reason(PERIPHERAL_CAMERA) {
            return self.deny_camera(out, platform, snapshots, reason).await;
        }
        if platform.privacy_revokes_peripherals() {
            return self
                .deny_camera(out, platform, snapshots, ReasonCode::PolicyDenied)
                .await;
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
                    let message = close_pending_notice(
                        &mut self.camera_notice,
                        old.request_id,
                        PERIPHERAL_CAMERA,
                        APPROVAL_STATE_DENIED,
                    );
                    self.queue_opt(out, message);
                } else if let Some((request_id, generation)) = self.camera_notice.take() {
                    // A new pending request replaces any previous active approval.
                    self.notify(
                        out,
                        PERIPHERAL_CAMERA,
                        request_id,
                        next_generation(generation),
                        APPROVAL_STATE_DENIED,
                    );
                    self.stop_camera_platform(platform).await;
                    snapshots.release(PERIPHERAL_CAMERA, 0);
                }
                let request_id = fresh_request_id();
                self.camera_pending = Some(PendingCamera {
                    request_id,
                    generation,
                });
                self.camera_notice = Some((request_id, 1));
                self.notify(
                    out,
                    PERIPHERAL_CAMERA,
                    request_id,
                    1,
                    APPROVAL_STATE_PENDING,
                );
            }
            Decision::Allow { .. } => {
                if self.camera_forwarded == Some(generation)
                    && self.camera_notice.is_some()
                    && self.camera_pending.is_none()
                {
                    return Ok(());
                }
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
                    let message = close_pending_notice(
                        &mut self.camera_notice,
                        request_id,
                        PERIPHERAL_CAMERA,
                        APPROVAL_STATE_DENIED,
                    );
                    self.queue_opt(out, message);
                    snapshots.release(PERIPHERAL_CAMERA, 0);
                    self.refuse(out, PERIPHERAL_CAMERA, ReasonCode::ModuleBusy);
                    return Ok(());
                }
                self.camera_forwarded = Some(generation);
                self.camera_notice = Some((request_id, notice_generation));
                self.notify(
                    out,
                    PERIPHERAL_CAMERA,
                    request_id,
                    notice_generation,
                    APPROVAL_STATE_APPROVED,
                );
            }
            Decision::Deny { reason } => {
                self.deny_camera(out, platform, snapshots, reason).await?;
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
            let message = close_pending_notice(
                &mut self.camera_notice,
                request_id,
                PERIPHERAL_CAMERA,
                APPROVAL_STATE_DENIED,
            );
            self.queue_opt(out, message);
            snapshots.release(PERIPHERAL_CAMERA, 0);
            self.refuse(out, PERIPHERAL_CAMERA, reason);
            return Ok(());
        }
        let notice_generation = approve_and_store(&mut self.camera_notice, request_id);
        platform.request(Request::Camera(generation)).await?;
        if platform.peripheral_occupancy(PERIPHERAL_CAMERA) == PeripheralOccupancy::Busy {
            self.camera_notice = Some((request_id, notice_generation));
            let message = close_pending_notice(
                &mut self.camera_notice,
                request_id,
                PERIPHERAL_CAMERA,
                APPROVAL_STATE_DENIED,
            );
            self.queue_opt(out, message);
            snapshots.release(PERIPHERAL_CAMERA, 0);
            self.refuse(out, PERIPHERAL_CAMERA, ReasonCode::ModuleBusy);
            return Ok(());
        }
        self.camera_forwarded = Some(generation);
        self.camera_notice = Some((request_id, notice_generation));
        self.notify(
            out,
            PERIPHERAL_CAMERA,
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
                    self.notify(
                        out,
                        PERIPHERAL_GAMEPAD,
                        request_id,
                        1,
                        APPROVAL_STATE_PENDING,
                    );
                }
            }
            Decision::Allow { .. } => {
                // Reuse the active approved request/generation for later input
                // batches instead of allocating and announcing a new request.
                if self.gamepad_approved
                    && self.gamepad_notice.is_some()
                    && self.gamepad_pending.is_none()
                {
                    platform.request(Request::Input(events)).await?;
                    return Ok(());
                }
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
                self.notify(
                    out,
                    PERIPHERAL_GAMEPAD,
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
            let message = close_pending_notice(
                &mut self.gamepad_notice,
                request_id,
                PERIPHERAL_GAMEPAD,
                APPROVAL_STATE_DENIED,
            );
            self.queue_opt(out, message);
            snapshots.release(PERIPHERAL_GAMEPAD, 0);
            self.refuse(out, PERIPHERAL_GAMEPAD, reason);
            return Ok(());
        }
        let notice_generation = approve_and_store(&mut self.gamepad_notice, request_id);
        if !pending.events.is_empty() {
            platform.request(Request::Input(pending.events)).await?;
        }
        self.gamepad_approved = true;
        self.gamepad_notice = Some((request_id, notice_generation));
        self.notify(
            out,
            PERIPHERAL_GAMEPAD,
            request_id,
            notice_generation,
            APPROVAL_STATE_APPROVED,
        );
        Ok(())
    }

    /// Releases a pending or active gamepad approval on explicit controller
    /// release (`ReleaseAll`) so the controller/client cannot reuse it.
    pub(super) fn release_gamepad_on_release(
        &mut self,
        out: &Outbox,
        snapshots: &mut SnapshotSupervisor,
    ) {
        let had_state = self.gamepad_pending.is_some()
            || self.gamepad_approved
            || self.gamepad_notice.is_some();
        if let Some(pending) = self.gamepad_pending.take() {
            self.queue_opt(out, cancel_msg(PERIPHERAL_GAMEPAD, pending.request_id));
            let message = close_pending_notice(
                &mut self.gamepad_notice,
                pending.request_id,
                PERIPHERAL_GAMEPAD,
                APPROVAL_STATE_DENIED,
            );
            self.queue_opt(out, message);
        }
        if let Some((request_id, generation)) = self.gamepad_notice.take() {
            self.queue_opt(out, cancel_msg(PERIPHERAL_GAMEPAD, request_id));
            self.notify(
                out,
                PERIPHERAL_GAMEPAD,
                request_id,
                next_generation(generation),
                APPROVAL_STATE_DENIED,
            );
        }
        self.gamepad_approved = false;
        self.gamepad_occupied = false;
        if had_state {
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
            self.queue_opt(out, cancel_msg(PERIPHERAL_GAMEPAD, pending.request_id));
            let message = close_pending_notice(
                &mut self.gamepad_notice,
                pending.request_id,
                PERIPHERAL_GAMEPAD,
                APPROVAL_STATE_DENIED,
            );
            self.queue_opt(out, message);
        }
        if let Some((request_id, generation)) = self.gamepad_notice.take() {
            self.notify(
                out,
                PERIPHERAL_GAMEPAD,
                request_id,
                next_generation(generation),
                APPROVAL_STATE_DENIED,
            );
        }
        if self.gamepad_approved {
            self.gamepad_approved = false;
            if let Err(e) = platform
                .request(Request::Input(vec![InputEvent::ReleaseAll]))
                .await
            {
                warn!("can't release gamepad after revocation: {e:#}");
            }
        }
        self.gamepad_occupied = false;
        if had_state {
            snapshots.release(PERIPHERAL_GAMEPAD, 0);
        }
        if refuse {
            self.refuse(out, PERIPHERAL_GAMEPAD, reason);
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
        self.close_camera_notice(out, state);
        self.stop_camera_platform(platform).await;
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
            let message = close_pending_notice(
                &mut self.gamepad_notice,
                pending.request_id,
                PERIPHERAL_GAMEPAD,
                state,
            );
            self.queue_opt(out, message);
        }
        if let Some((request_id, generation)) = self.gamepad_notice.take() {
            self.notify(
                out,
                PERIPHERAL_GAMEPAD,
                request_id,
                next_generation(generation),
                state,
            );
        }
        if self.gamepad_approved {
            self.gamepad_approved = false;
            if let Err(e) = platform
                .request(Request::Input(vec![InputEvent::ReleaseAll]))
                .await
            {
                warn!("can't release gamepad after termination: {e:#}");
            }
        }
        self.gamepad_occupied = false;
        snapshots.release(PERIPHERAL_GAMEPAD, 0);
        Ok(())
    }

    /// Revokes all peripheral approvals and returns/cleans up devices.
    /// Continues per module even if one cleanup operation fails.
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
            mic.close_approval(out, 0, APPROVAL_STATE_DENIED, true);
            mic.refuse(out, PERIPHERAL_MIC, reason);
            snapshots.release(PERIPHERAL_MIC, 0);
            if let Err(e) = mic.stop(platform, incoming).await {
                warn!("can't release microphone during peripheral revocation: {e:#}");
            }
        }

        let camera_active = self.camera_pending.is_some()
            || self.camera_forwarded.is_some()
            || self.camera_notice.is_some();
        if camera_active {
            self.close_camera_notice(out, APPROVAL_STATE_DENIED);
            self.stop_camera_platform(platform).await;
            snapshots.release(PERIPHERAL_CAMERA, 0);
            self.refuse(out, PERIPHERAL_CAMERA, reason);
        }

        let gamepad_active = self.gamepad_pending.is_some()
            || self.gamepad_approved
            || self.gamepad_notice.is_some();
        if gamepad_active {
            if let Some(pending) = self.gamepad_pending.take() {
                let message = close_pending_notice(
                    &mut self.gamepad_notice,
                    pending.request_id,
                    PERIPHERAL_GAMEPAD,
                    APPROVAL_STATE_DENIED,
                );
                self.queue_opt(out, message);
            }
            if let Some((request_id, generation)) = self.gamepad_notice.take() {
                self.notify(
                    out,
                    PERIPHERAL_GAMEPAD,
                    request_id,
                    next_generation(generation),
                    APPROVAL_STATE_DENIED,
                );
            }
            if self.gamepad_approved {
                self.gamepad_approved = false;
                if let Err(e) = platform
                    .request(Request::Input(vec![InputEvent::ReleaseAll]))
                    .await
                {
                    warn!("can't release gamepad during peripheral revocation: {e:#}");
                }
            }
            self.gamepad_occupied = false;
            snapshots.release(PERIPHERAL_GAMEPAD, 0);
            self.refuse(out, PERIPHERAL_GAMEPAD, reason);
        }
        Ok(())
    }

    /// Releases all peripheral resources and reports returned occupancy at
    /// session end. Microphone release happens before reporting Free occupancy.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn end_session<P: Platform>(
        &mut self,
        out: &Outbox,
        platform: &mut P,
        incoming: &ControllerReceiver,
        snapshots: &mut SnapshotSupervisor,
        mic: &mut MicSession,
    ) -> Result<()> {
        let mic_active = mic.pending.is_some()
            || mic.notice.is_some()
            || mic.active
            || mic.authority.is_some()
            || mic.lease.is_some();
        if mic_active {
            mic.close_approval(out, 0, APPROVAL_STATE_DENIED, false);
            snapshots.release(PERIPHERAL_MIC, 0);
            if let Err(e) = mic.stop(platform, incoming).await {
                warn!("can't release microphone at session end: {e:#}");
            }
        }

        self.close_camera_notice(out, APPROVAL_STATE_DENIED);
        self.stop_camera_platform(platform).await;
        snapshots.release(PERIPHERAL_CAMERA, 0);

        if let Some(pending) = self.gamepad_pending.take() {
            let message = close_pending_notice(
                &mut self.gamepad_notice,
                pending.request_id,
                PERIPHERAL_GAMEPAD,
                APPROVAL_STATE_DENIED,
            );
            self.queue_opt(out, message);
        }
        if let Some((request_id, generation)) = self.gamepad_notice.take() {
            self.notify(
                out,
                PERIPHERAL_GAMEPAD,
                request_id,
                next_generation(generation),
                APPROVAL_STATE_DENIED,
            );
        }
        if self.gamepad_approved {
            self.gamepad_approved = false;
            if let Err(e) = platform
                .request(Request::Input(vec![InputEvent::ReleaseAll]))
                .await
            {
                warn!("can't release gamepad at session end: {e:#}");
            }
        }
        self.gamepad_occupied = false;
        snapshots.release(PERIPHERAL_GAMEPAD, 0);
        self.publish_occupancy(out, PERIPHERAL_CAMERA, PeripheralOccupancy::Free);
        self.publish_occupancy(out, PERIPHERAL_GAMEPAD, PeripheralOccupancy::Free);
        self.publish_occupancy(out, PERIPHERAL_MIC, PeripheralOccupancy::Free);
        self.retry_pending(out);
        mic.retry_pending(out);
        Ok(())
    }
}
