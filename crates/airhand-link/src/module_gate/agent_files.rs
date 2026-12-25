//! Minimal clipboard-files surface for the `profile-agent` build.
//!
//! Agent builds exclude `crates/airhand-link/src/files/` (`clipboard.files` is
//! outside the agent seed). The host session loop still references the
//! `Files` handle and `RemoteOffer` request type; this stand-in keeps those
//! types without compiling the file transfer implementation.

#![allow(dead_code)]

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use airhand_proto::files::{FileEntry, FileError, FileMsg};

use crate::lanes::LaneStreams;
use crate::paths::Paths;
use crate::secure::FileKeys;
use crate::tasks::OwnedTask;

pub use airhand_proto::files::{MAX_FETCHES, MAX_SERVING, WINDOW};

/// Sends file messages to the peer (host side: the session outbox).
pub trait Peer: Send + Sync + 'static {
    fn send(&self, msg: FileMsg) -> bool;
    fn close(&self) {}
}

/// Reads local files to serve to the controller.
pub trait Provider: Send + Sync + 'static {
    fn items(&self) -> Vec<FileEntry>;
    fn read_dir(&self, path: &[String]) -> Result<Vec<FileEntry>, FileError>;
    fn open(
        &self,
        path: &[String],
        offset: u64,
    ) -> Result<(Box<dyn std::io::Read + Send>, FileEntry), FileError>;
}

/// One controller file offer placed in the local clipboard.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RemoteOffer {
    key: u64,
}

impl RemoteOffer {
    /// Mark the offer as ready; no-op in the agent stub.
    pub fn ready(&self) {}
    /// Offer identifier.
    pub fn key(&self) -> u64 {
        self.key
    }
}

/// Placeholder remote file handle used by the clipboard-files API.
#[derive(Debug)]
pub struct RemoteFile;

/// Local file provider stand-in; serves no items in the agent build.
#[derive(Default)]
pub struct LocalFs;

impl LocalFs {
    /// Create an empty local file provider.
    pub fn new(_paths: &[std::path::PathBuf]) -> Self {
        Self
    }
    /// True when the provider has nothing to offer.
    pub fn is_empty(&self) -> bool {
        true
    }
}

impl Provider for LocalFs {
    fn items(&self) -> Vec<FileEntry> {
        Vec::new()
    }

    fn read_dir(&self, _path: &[String]) -> Result<Vec<FileEntry>, FileError> {
        Ok(Vec::new())
    }

    fn open(
        &self,
        _path: &[String],
        _offset: u64,
    ) -> Result<(Box<dyn std::io::Read + Send>, FileEntry), FileError> {
        Err(FileError::Closed)
    }
}

/// Session clipboard-files handle stand-in.
#[derive(Clone)]
pub(crate) struct Files {
    paused: Arc<AtomicBool>,
}

pub(crate) struct FilesAccept;

impl FilesAccept {
    pub(crate) fn start(self) -> OwnedTask<()> {
        OwnedTask(tokio::spawn(std::future::pending()))
    }
}

impl Files {
    pub(crate) fn deferred(
        _session_id: u64,
        _paths: Paths,
        _keys: FileKeys,
        _limit: Option<u64>,
        _peer: impl Peer,
        _files: LaneStreams,
    ) -> (Self, FilesAccept) {
        (
            Self {
                paused: Arc::new(AtomicBool::new(false)),
            },
            FilesAccept,
        )
    }

    pub fn set_paused(&self, paused: bool) {
        self.paused.store(paused, Ordering::Release);
    }

    pub(crate) fn paused(&self) -> bool {
        self.paused.load(Ordering::Acquire)
    }

    pub fn handle(&self, _msg: FileMsg) -> Option<RemoteOffer> {
        None
    }

    pub fn remote_cleared(&self) {}

    pub fn close(&self) {}
}
