use std::sync::Arc;

use rete_link::{controller::Clip, files::RemoteOffer};
use tokio::sync::watch;
use tracing::warn;

use super::{ClipSync, Desktop, HostMsg, Privacy, Result, protection_guard::admit_input};
use crate::host::{clip_provider, virtual_display::ProtectedInput};

enum Permission {
    Disabled,
    Plain,
    Protected,
}

impl Permission {
    fn for_session(available: bool, required: bool, confirmed: bool) -> Self {
        match (available, required, confirmed) {
            (false, _, _) | (true, true, false) => Self::Disabled,
            (true, false, _) => Self::Plain,
            (true, true, true) => Self::Protected,
        }
    }

    fn retains(&self, guarded: bool, permitted: bool) -> bool {
        permitted
            && match self {
                Self::Disabled => false,
                Self::Plain => !guarded,
                Self::Protected => guarded,
            }
    }

    fn ticket(&self, changes: &watch::Receiver<Privacy>) -> Option<ProtectedInput> {
        if !matches!(self, Self::Protected) {
            return None;
        }
        let snapshot = changes.borrow().clone();
        admit_input(changes, &snapshot)
    }
}

impl Desktop {
    fn clipboard_permission(&self) -> Permission {
        let available = self.injector.is_some() && !self.view_only;
        #[cfg(target_os = "linux")]
        let available = available && std::env::var_os("DISPLAY").is_some_and(|v| !v.is_empty());
        Permission::for_session(
            available,
            self.requires_input_protection(),
            self.identity.is_none(),
        )
    }

    pub(super) fn file_authority(&mut self) -> rete_link::host::session::ClipboardAuthority {
        use rete_link::host::session::ClipboardAuthority::*;
        self.reconcile_clipboard();
        match (&self.clip, &self.clip_generation) {
            (Some(clip), Some(owner)) if clip.permitted() => Guarded(Arc::downgrade(owner)),
            (Some(clip), None) if !clip.is_guarded() => Plain,
            _ => Disabled,
        }
    }

    pub(super) fn clear_clipboard(&mut self) {
        self.clip_generation = None;
        self.clip = None;
        if let Some(files) = &self.files {
            files.withdraw();
        }
    }

    pub(super) fn reconcile_clipboard(&mut self) {
        if self.clipboard_stopped {
            return;
        }
        let permission = self.clipboard_permission();
        if self
            .clip
            .as_ref()
            .is_some_and(|clip| permission.retains(clip.is_guarded(), clip.permitted()))
        {
            return;
        }
        self.clear_clipboard();
        self.clip = match permission {
            Permission::Disabled => None,
            Permission::Plain => Some(ClipSync::new()),
            Permission::Protected => permission.ticket(&self.privacy_changes).map(|ticket| {
                let owner = self.clip_generation.insert(Arc::new(()));
                ClipSync::guarded(super::protection_guard::clipboard_guard(owner, ticket))
            }),
        };
    }

    fn clipboard_denied(&mut self) -> Result<()> {
        if self.requires_input_protection() && self.identity.is_none() {
            return self.refresh_input_protection();
        }
        self.reconcile_clipboard();
        Ok(())
    }

    pub(super) fn apply_clipboard(&mut self, text: String) -> Result<()> {
        self.reconcile_clipboard();
        if let Some(clip) = self.clip.as_ref().filter(|clip| clip.permitted()) {
            clip.apply(text);
            return Ok(());
        }
        self.clipboard_denied()
    }

    pub(super) fn apply_clipboard_files(&mut self, offer: RemoteOffer) -> Result<()> {
        // Never reconcile into a new generation between admission and placement.
        let permission = self.clipboard_permission();
        if let Some(clip) = &self.clip
            && permission.retains(clip.is_guarded(), clip.permitted())
        {
            clip.apply_files(offer);
            return Ok(());
        }
        offer.ready();
        self.clipboard_denied()
    }

    // Check the instance that produced the update. Replacing it here could
    // authorize an old update with a newly acquired ticket.
    fn clipboard_send_permitted(&mut self) -> Result<bool> {
        let permission = self.clipboard_permission();
        if self
            .clip
            .as_ref()
            .is_some_and(|clip| permission.retains(clip.is_guarded(), clip.permitted()))
        {
            return Ok(true);
        }
        self.clipboard_denied()?;
        Ok(false)
    }

    pub(super) async fn poll_clipboard(&mut self) -> Result<()> {
        self.reconcile_clipboard();
        let update = self.clip.as_mut().and_then(ClipSync::poll);
        if !self.clipboard_send_permitted()? {
            return Ok(());
        }
        match update {
            Some(Clip::Text(text)) => {
                if let Some(files) = &self.files {
                    files.withdraw();
                }
                if self.clipboard_send_permitted()?
                    && let Err(error) = self.out.send(&HostMsg::Clipboard { text })
                {
                    warn!(
                        session_id = self.session_id,
                        "dropped a clipboard update: {error:#}"
                    );
                }
            }
            Some(Clip::Image { png, .. }) => {
                if let Some(files) = &self.files {
                    files.offer_image(png);
                }
            }
            Some(Clip::Files(paths)) => {
                if let Some(files) = self.files.clone() {
                    let guarded = self.clip.as_ref().is_some_and(ClipSync::is_guarded);
                    let mut changes = self.privacy_changes.clone();
                    let prepare = clip_provider(paths);
                    tokio::pin!(prepare);
                    loop {
                        tokio::select! {
                            provider = &mut prepare => {
                                if self.clipboard_send_permitted()?
                                    && let Some(provider) = provider
                                {
                                    files.offer(provider);
                                }
                                break;
                            }
                            _ = changes.changed(), if guarded => {
                                if !self.clipboard_send_permitted()? {
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            None => {}
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "clipboard_protection_tests.rs"]
mod tests;
