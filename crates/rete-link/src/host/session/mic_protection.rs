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
}

impl MicSession {
    pub(super) fn cancel_pending(&mut self, out: &Outbox) {
        if let Some(id) = self.pending.take() {
            let generation = self
                .notice
                .and_then(|(notice_id, generation)| (notice_id == id).then_some(generation))
                .map(crate::peripheral::next_generation)
                .unwrap_or(2);
            send_approval_notice(out, "media.mic", 0, 0, id, generation, 2);
            self.notice = None;
        }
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
            send_approval_notice(
                out,
                "media.mic",
                0,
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
                            self.cancel_pending(out);
                            snapshots.release("media.mic", 0);
                            self.stop(platform, incoming).await?;
                            deny_mic_protection(out, expected, current)?;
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
                    send_approval_notice(out, "media.mic", 0, 0, request_id, generation, 1);
                    self.notice = Some((request_id, generation));
                } else if self.notice.is_none() {
                    let request_id = fresh_request_id();
                    send_approval_notice(out, "media.mic", 0, 0, request_id, 1, 1);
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
                    send_approval_notice(out, "media.mic", 0, 0, request_id, generation, 2);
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
                    send_approval_notice(out, "media.mic", 0, 0, id, 1, 0);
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
        let current = platform.mic_protection();
        if !self.active || !expected.permits(current) {
            if !self.active {
                self.lease = None;
            }
            return Ok(Err(MicDenial::Authority(current)));
        }
        incoming.set_mic(platform.mic());
        Ok(Ok(()))
    }
}
