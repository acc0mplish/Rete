use super::*;
use std::sync::Weak;

/// A pending offer never keeps a protected clipboard instance alive.
pub enum ClipboardAuthority {
    Plain,
    Disabled,
    Guarded(Weak<()>),
}

impl ClipboardAuthority {
    pub(super) fn matches(&self, current: &Self) -> bool {
        match (self, current) {
            (Self::Plain, Self::Plain) => true,
            (Self::Guarded(old), Self::Guarded(now)) => old.ptr_eq(now) && old.strong_count() > 0,
            _ => false,
        }
    }
}

pub(super) async fn start_pending_files_after_approval<P: Platform>(
    admitted: &Admitted,
    view_only: bool,
    enforcer: &SessionModeEnforcer,
    snapshots: &mut SnapshotSupervisor,
    platform: &mut P,
    out: &Outbox,
    files: Option<&crate::files::Files>,
    pending_files: &mut Option<PendingFiles>,
) -> Result<()> {
    let Some(pending) = pending_files.take() else {
        return Ok(());
    };
    let Some(Decision::Allow { constraints }) = snapshots.decision("clipboard.files").cloned()
    else {
        pending.offer.ready();
        return Ok(());
    };
    let effective = if view_only {
        SessionMode::ViewOnly
    } else {
        admitted.mode
    };
    if !enforcer.module_allowed("clipboard.files", effective, None) {
        pending.offer.ready();
        send_approval_notice(out, "clipboard.files", 0, 0, pending.request_id, 2, 2);
        send_module_refusal(
            out,
            "clipboard.files",
            0,
            0,
            ReasonCode::SessionModeForbidden,
        );
        snapshots.release("clipboard.files", 0);
        return Ok(());
    }
    if let Some(reason) = snapshots.blocked_reason("clipboard.files") {
        pending.offer.ready();
        send_approval_notice(out, "clipboard.files", 0, 0, pending.request_id, 2, 2);
        send_module_refusal(out, "clipboard.files", 0, 0, reason);
        return Ok(());
    }
    if !pending.authority.matches(&platform.clipboard_authority()) {
        pending.offer.ready();
        send_approval_notice(out, "clipboard.files", 0, 0, pending.request_id, 2, 2);
        send_module_refusal(out, "clipboard.files", 0, 0, ReasonCode::ApprovalDenied);
        return Ok(());
    }
    if constraints.read_only {
        send_approval_notice(out, "clipboard.files", 0, 0, pending.request_id, 2, 1);
        // DownloadOnly: approved offer cannot upload controller files to host.
        pending.offer.ready();
        return Ok(());
    }
    if let Some(files) = files
        && !view_only
    {
        files.set_paused(false);
    }
    platform
        .request(Request::ClipboardFiles(pending.offer))
        .await?;
    send_approval_notice(out, "clipboard.files", 0, 0, pending.request_id, 2, 1);
    Ok(())
}
