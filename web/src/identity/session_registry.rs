use std::collections::HashMap;

use tokio::sync::mpsc;

use super::{organization::Tab, session_grants::Grant};

struct Session {
    grant: Grant,
    tab: Tab,
    commands: mpsc::Receiver<()>,
}

#[derive(Default)]
pub(super) struct SessionRegistry {
    sessions: HashMap<u64, Session>,
}

impl SessionRegistry {
    pub(super) fn open(&mut self, grant: &Grant, tab: &Tab) -> mpsc::Sender<()> {
        let (sender, commands) = mpsc::channel(1);
        self.sessions.insert(
            grant.number,
            Session {
                grant: grant.clone(),
                tab: tab.clone(),
                commands,
            },
        );
        sender
    }

    pub(super) fn receive(&mut self, grant: &Grant) -> Option<()> {
        let session = self.sessions.get_mut(&grant.number)?;
        if !session.grant.matches(grant) {
            return None;
        }
        session.commands.try_recv().ok()
    }

    pub(super) fn retain_tabs(&mut self, keep: impl Fn(&Tab) -> bool) {
        self.sessions.retain(|_, session| keep(&session.tab));
    }

    pub(super) fn remove_disconnected(&mut self) {
        self.sessions
            .retain(|_, session| !session.commands.is_closed());
    }

    pub(super) fn len(&self) -> usize {
        self.sessions.len()
    }
}
