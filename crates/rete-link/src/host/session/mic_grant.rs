use super::*;

pub(super) enum MicDenial {
    Authority(MicProtection),
    Policy(ReasonCode),
    /// The platform failed to open a concrete microphone device (for example
    /// `module_busy` when another session holds it).
    Open(ReasonCode),
}

pub(super) fn deny_mic_protection(
    out: &Outbox,
    expected: MicProtection,
    current: MicProtection,
) -> Result<()> {
    use MicProtection::*;
    if (expected == NoControl || current == NoControl) && expected != Blocked && current != Blocked {
        send_module_refusal(out, "media.mic", 0, 0, ReasonCode::SessionModeForbidden);
        return Ok(());
    }
    send_module_refusal(out, "media.mic", 0, 0, ReasonCode::ApprovalDenied);
    if expected == Plain && current == Plain {
        return Ok(());
    }
    out.send(&HostMsg::Mic {
        state: rete_proto::session::MicState::Failed,
        detail: Some("input-protection-required".into()),
    })?;
    Ok(())
}

impl MicSession {
    // PolicyDecision carries no request ID. Remove the protected snapshot
    // before on_signal can promote a newer request under an older approval.
    pub(super) async fn reject_unbound_allow(
        &mut self,
        platform: &mut impl Platform,
        incoming: &ControllerReceiver,
        out: &Outbox,
        snapshots: &mut SnapshotSupervisor,
    ) -> Result<bool> {
        if self.pending.is_none() || self.authority == Some(MicProtection::Plain) {
            return Ok(false);
        }
        let current = platform.mic_protection();
        let expected = self.authority.unwrap_or(MicProtection::NoControl);
        self.cancel_pending(out);
        snapshots.release("media.mic", 0);
        let stopped = self.stop(platform, incoming).await;
        deny_mic_protection(out, expected, current)?;
        stopped?;
        Ok(true)
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn start_pending_mic_after_approval<P: Platform>(
    session_id: u64,
    admitted: &Admitted,
    view_only: bool,
    enforcer: &SessionModeEnforcer,
    exclusive: &Arc<ExclusiveModuleArbiter>,
    snapshots: &mut SnapshotSupervisor,
    platform: &mut P,
    incoming: &ControllerReceiver,
    out: &Outbox,
    mic: &mut MicSession,
) -> Result<()> {
    let current = platform.mic_protection();
    mic.retire_stale(current, platform, incoming, out, snapshots)
        .await?;
    let (Some(expected), Some(request_id)) = (mic.authority, mic.pending.take()) else {
        return Ok(());
    };
    let Some(Decision::Allow { constraints }) = snapshots.decision("media.mic").cloned() else {
        return Ok(());
    };
    let effective = if view_only {
        SessionMode::ViewOnly
    } else {
        admitted.mode
    };
    let current = platform.mic_protection();
    let result = if !enforcer.module_allowed("media.mic", effective, None) {
        Err(MicDenial::Policy(ReasonCode::SessionModeForbidden))
    } else if let Some(reason) = snapshots.blocked_reason("media.mic") {
        Err(MicDenial::Policy(reason))
    } else if !expected.permits(current) {
        Err(MicDenial::Authority(current))
    } else if constraints.read_only {
        Ok(())
    } else {
        mic.open(session_id, expected, None, exclusive, platform, incoming)
            .await?
    };
    let generation = mic
        .notice
        .and_then(|(notice_id, generation)| (notice_id == request_id).then_some(generation))
        .map(crate::peripheral::next_generation)
        .unwrap_or(2);
    let approved = result.is_ok();
    mic.send_approval(
        out,
        0,
        request_id,
        generation,
        if approved { 1 } else { 2 },
    );
    if approved {
        mic.notice = Some((request_id, generation));
    } else {
        mic.notice = None;
    }
    if let Err(reason) = result {
        snapshots.release("media.mic", 0);
        mic.stop(platform, incoming).await?;
        match reason {
            MicDenial::Authority(current) => deny_mic_protection(out, expected, current)?,
            MicDenial::Policy(reason) => send_module_refusal(out, "media.mic", 0, 0, reason),
            MicDenial::Open(reason) => send_module_refusal(out, "media.mic", 0, 0, reason),
        }
    }
    Ok(())
}
