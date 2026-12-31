use super::*;
use super::mic_grant::MicDenial;

/// Authority for one microphone admission. A protected epoch cannot be reused after loss.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MicProtection {
    Plain,
    /// Control is unavailable, independently of input protection policy.
    NoControl,
    Blocked,
    Protected(u64),
}

impl MicProtection {
    pub(super) fn permits(self, current: Self) -> bool {
        matches!(self, Self::Plain | Self::Protected(_)) && self == current
    }
}

pub(super) fn plain_mic_sink(platform: &impl Platform) -> Option<Arc<dyn MicSink>> {
    (platform.mic_protection() == MicProtection::Plain)
        .then(|| platform.mic())
        .flatten()
}

pub(super) async fn wait_mic_turn(waiting: &Option<(MicProtection, Option<MicArrival>)>) {
    if let Some((_, Some(arrival))) = waiting {
        arrival.arbiter.wait_turn("media.mic", arrival.session_id, arrival.seq).await;
    }
}

#[derive(Default)]
pub(super) struct MicSession {
    pub(super) authority: Option<MicProtection>,
    pub(super) pending: Option<[u8; 16]>,
    /// Last active approval notice `(request_id, generation)` so revocation
    /// and cleanup can close the controller-visible approval state.
    pub(super) notice: Option<([u8; 16], u16)>,
    pub(super) active: bool,
    pub(super) lease: Option<ExclusiveLease>,
    /// Best-effort approval/cancel messages whose queue send was full.
    pending_notices: Vec<HostMsg>,
}

impl MicSession {
    pub(super) fn queue_message(&mut self, out: &Outbox, msg: HostMsg) {
        if self.pending_notices.is_empty() {
            match out.send(&msg) {
                Ok(()) | Err(crate::host::SendError::Closed)
                | Err(crate::host::SendError::TooLarge) => {}
                Err(crate::host::SendError::Full) => self.pending_notices.push(msg),
            }
        } else {
            self.pending_notices.push(msg);
        }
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

    pub(super) fn send_approval(
        &mut self,
        out: &Outbox,
        subsession_id: u32,
        request_id: [u8; 16],
        generation: u16,
        state: u8,
    ) {
        if let Some(extension_id) = crate::peripheral::module_extension_id("media.mic") {
            self.queue_message(
                out,
                HostMsg::ApprovalNotice(rete_proto::session::ApprovalNotice {
                    request_id,
                    extension_id,
                    subsession_id,
                    approval_generation: generation,
                    terminal_id: 0,
                    state,
                }),
            );
        }
    }

    fn send_cancel(&mut self, out: &Outbox, request_id: [u8; 16]) {
        if let Some(cancel) = crate::peripheral::approval_cancel("media.mic", request_id) {
            self.queue_message(out, HostMsg::ApprovalCancel(cancel));
        }
    }

    pub(super) fn refuse(&mut self, out: &Outbox, module: &str, reason: ReasonCode) {
        if let Some(extension_id) = crate::peripheral::module_extension_id(module) {
            self.queue_message(
                out,
                HostMsg::ModuleRefusal(ModuleRefusal {
                    extension_id,
                    subsession_id: 0,
                    terminal_id: 0,
                    reason: reason.as_u8(),
                }),
            );
        }
    }

    /// Closes pending and/or active approval state with a terminal notice.
    /// When `cancel` is set (pending cancellation and microphone off), an
    /// `ApprovalCancel` precedes the terminal notice as required by the PRD.
    pub(super) fn close_approval(
        &mut self,
        out: &Outbox,
        subsession_id: u32,
        state: u8,
        cancel: bool,
    ) {
        if let Some(request_id) = self.pending.take() {
            let generation = self
                .notice
                .and_then(|(notice_id, generation)| {
                    (notice_id == request_id).then_some(generation)
                })
                .map(crate::peripheral::next_generation)
                .unwrap_or(2);
            if cancel {
                self.send_cancel(out, request_id);
            }
            self.send_approval(out, subsession_id, request_id, generation, state);
            self.notice = None;
        }
        if let Some((request_id, generation)) = self.notice.take() {
            if cancel {
                self.send_cancel(out, request_id);
            }
            self.send_approval(
                out,
                subsession_id,
                request_id,
                crate::peripheral::next_generation(generation),
                state,
            );
        }
    }

    pub(super) fn cancel_pending(&mut self, out: &Outbox) {
        if let Some(id) = self.pending.take() {
            let generation = self
                .notice
                .and_then(|(notice_id, generation)| (notice_id == id).then_some(generation))
                .map(crate::peripheral::next_generation)
                .unwrap_or(2);
            self.send_cancel(out, id);
            self.send_approval(out, 0, id, generation, 2);
            self.notice = None;
        }
    }

    /// Stops the microphone after closing any pending or active approval with
    /// `ApprovalCancel` and a terminal notice.
    pub(super) async fn disable(
        &mut self,
        platform: &mut impl Platform,
        incoming: &ControllerReceiver,
        out: &Outbox,
        snapshots: &mut SnapshotSupervisor,
    ) -> Result<()> {
        self.close_approval(out, 0, 2, true);
        snapshots.release("media.mic", 0);
        self.stop(platform, incoming).await
    }

    pub(super) async fn stop(&mut self, platform: &mut impl Platform, incoming: &ControllerReceiver) -> Result<()> {
        incoming.set_mic(None);
        self.authority = None;
        self.pending = None;
        let result = if std::mem::take(&mut self.active) || self.lease.is_some() {
            platform.request(Request::Mic(false)).await
        } else {
            Ok(())
        };
        self.lease = None;
        result
    }

    pub(super) async fn retire_stale(
        &mut self,
        current: MicProtection,
        platform: &mut impl Platform,
        incoming: &ControllerReceiver,
        out: &Outbox,
        snapshots: &mut SnapshotSupervisor,
    ) -> Result<bool> {
        let Some(expected) = self.authority.filter(|proof| !proof.permits(current)) else {
            return Ok(false);
        };
        self.cancel_pending(out);
        if let Some((request_id, generation)) = self.notice.take() {
            self.send_approval(
                out,
                0,
                request_id,
                crate::peripheral::next_generation(generation),
                2,
            );
        }
        snapshots.release("media.mic", 0);
        if let Err(e) = self.stop(platform, incoming).await {
            warn!("can't release microphone after protection changed: {e:#}");
        }
        deny_mic_protection(out, expected, current)?;
        Ok(true)
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn admit(
        &mut self,
        session_id: u64,
        expected: MicProtection,
        arrival: Option<MicArrival>,
        exclusive: &Arc<ExclusiveModuleArbiter>,
        decide: &(dyn Fn(u64, &str) -> Decision + Sync),
        snapshots: &mut SnapshotSupervisor,
        platform: &mut impl Platform,
        incoming: &ControllerReceiver,
        out: &Outbox,
    ) -> Result<()> {
        self.retire_stale(expected, platform, incoming, out, snapshots).await?;
        let decision = if let Some(reason) = snapshots.blocked_reason("media.mic") {
            Decision::deny(reason)
        } else if snapshots.check_new_session("media.mic").is_err() {
            Decision::deny(ReasonCode::AuditUnavailable)
        } else {
            decide(session_id, "media.mic")
        };
        let current = platform.mic_protection();
        if !expected.permits(current) {
            if !self.retire_stale(current, platform, incoming, out, snapshots).await? {
                deny_mic_protection(out, expected, current)?;
            }
            return Ok(());
        }
        match &decision {
            Decision::Allow { constraints } => {
                if !constraints.read_only
                    && let Err(reason) = self.open(session_id, expected, arrival, exclusive, platform, incoming).await?
                {
                    match reason {
                        MicDenial::Authority(current) => {
                            self.close_approval(out, 0, 2, true);
                            snapshots.release("media.mic", 0);
                            self.stop(platform, incoming).await?;
                            deny_mic_protection(out, expected, current)?;
                        }
                        MicDenial::Open(reason) => {
                            self.close_approval(out, 0, 2, true);
                            snapshots.release("media.mic", 0);
                            self.stop(platform, incoming).await?;
                            send_module_refusal(out, "media.mic", 0, 0, reason);
                        }
                        MicDenial::Policy(reason) => send_module_refusal(out, "media.mic", 0, 0, reason),
                    }
                    return Ok(());
                }
                if let Some(request_id) = self.pending.take() {
                    let generation = self
                        .notice
                        .and_then(|(notice_id, generation)| {
                            (notice_id == request_id).then_some(generation)
                        })
                        .map(crate::peripheral::next_generation)
                        .unwrap_or(2);
                    self.send_approval(out, 0, request_id, generation, 1);
                    self.notice = Some((request_id, generation));
                } else if self.notice.is_none() {
                    let request_id = fresh_request_id();
                    self.send_approval(out, 0, request_id, 1, 1);
                    self.notice = Some((request_id, 1));
                }
            }
            Decision::Deny { reason } => {
                if let Some(request_id) = self.pending.take() {
                    let generation = self
                        .notice
                        .and_then(|(notice_id, generation)| {
                            (notice_id == request_id).then_some(generation)
                        })
                        .map(crate::peripheral::next_generation)
                        .unwrap_or(2);
                    self.send_approval(out, 0, request_id, generation, 2);
                    self.notice = None;
                }
                send_module_refusal(out, "media.mic", 0, 0, *reason);
                return Ok(());
            }
            Decision::Pending { .. } => {
                if self.pending.is_none() {
                    let id = fresh_request_id();
                    self.pending = Some(id);
                    self.notice = Some((id, 1));
                    self.send_approval(out, 0, id, 1, 0);
                }
            }
        }
        self.authority = Some(expected);
        snapshots.capture(ModuleKey::module("media.mic"), decision, unix_now());
        Ok(())
    }

    pub(super) async fn open(
        &mut self,
        session_id: u64,
        expected: MicProtection,
        arrival: Option<MicArrival>,
        exclusive: &Arc<ExclusiveModuleArbiter>,
        platform: &mut impl Platform,
        incoming: &ControllerReceiver,
    ) -> Result<Result<(), MicDenial>> {
        let current = platform.mic_protection();
        if !expected.permits(current) {
            return Ok(Err(MicDenial::Authority(current)));
        }
        if self.active {
            return Ok(Ok(()));
        }
        if self.lease.is_none() {
            let acquired = match &arrival {
                Some(arrival) => exclusive.acquire_at("media.mic", session_id, arrival.seq),
                None => exclusive.acquire("media.mic", session_id),
            };
            match acquired {
                Ok(lease) => self.lease = Some(lease),
                Err(reason) => return Ok(Err(MicDenial::Policy(reason))),
            }
        }
        drop(arrival);
        self.active = platform.start_mic(expected).await?;
        if !self.active {
            // No device lease exists after a failed open: release the arbiter
            // lease so another session can try and do not report self occupancy.
            self.lease = None;
            let current = platform.mic_protection();
            let failure = platform.mic_open_failure_reason();
            return Ok(Err(match failure {
                Some(reason) => MicDenial::Open(reason),
                None => MicDenial::Authority(current),
            }));
        }
        let current = platform.mic_protection();
        if !expected.permits(current) {
            return Ok(Err(MicDenial::Authority(current)));
        }
        incoming.set_mic(platform.mic());
        Ok(Ok(()))
    }
}
