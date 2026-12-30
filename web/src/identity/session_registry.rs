use std::collections::HashMap;

use tokio::sync::mpsc;

use super::{organization::Tab, session_grants::Grant};

#[cfg(all(test, unix))]
use super::socket_guard::SocketGuard;

enum Transport {
    Commands(mpsc::Receiver<()>),
    #[cfg(all(test, unix))]
    Socket(SocketGuard),
}

impl Transport {
    fn is_closed(&self) -> bool {
        match self {
            Self::Commands(commands) => commands.is_closed(),
            #[cfg(all(test, unix))]
            Self::Socket(socket) => socket.is_closed(),
        }
    }
}

struct Session {
    grant: Grant,
    tab: Tab,
    transport: Transport,
}

#[derive(Default)]
pub(super) struct SessionRegistry {
    sessions: HashMap<u64, Session>,
}

impl SessionRegistry {
    pub(super) fn open(&mut self, grant: &Grant, tab: &Tab) -> mpsc::Sender<()> {
        let (sender, commands) = mpsc::channel(1);
        self.insert(grant, tab, Transport::Commands(commands));
        sender
    }

    #[cfg(all(test, unix))]
    pub(super) fn open_socket(&mut self, grant: &Grant, tab: &Tab, stream: tokio::net::UnixStream) {
        self.insert(grant, tab, Transport::Socket(SocketGuard::new(stream)));
    }

    fn insert(&mut self, grant: &Grant, tab: &Tab, transport: Transport) {
        self.sessions.insert(
            grant.number,
            Session {
                grant: grant.clone(),
                tab: tab.clone(),
                transport,
            },
        );
    }

    #[cfg(all(test, unix))]
    pub(super) fn queue_socket_data(&self, grant: &Grant, data: &'static [u8]) -> Option<()> {
        let session = self.sessions.get(&grant.number)?;
        match &session.transport {
            Transport::Socket(socket) if session.grant.matches(grant) => socket.queue(data),
            _ => None,
        }
    }

    pub(super) fn receive(&mut self, grant: &Grant) -> Option<()> {
        let session = self.sessions.get_mut(&grant.number)?;
        if !session.grant.matches(grant) {
            return None;
        }
        match &mut session.transport {
            Transport::Commands(commands) => commands.try_recv().ok(),
            #[cfg(all(test, unix))]
            Transport::Socket(_) => None,
        }
    }

    pub(super) fn retain_tabs(&mut self, keep: impl Fn(&Tab) -> bool) {
        self.sessions.retain(|_, session| keep(&session.tab));
    }

    pub(super) fn remove_disconnected(&mut self) {
        self.sessions
            .retain(|_, session| !session.transport.is_closed());
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.sessions.len()
    }
}
