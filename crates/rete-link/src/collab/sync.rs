use super::*;
use crate::wire;
use loro::{ExportMode, VersionVector};
use tokio::io::{AsyncRead, AsyncWrite};

const SCHEMA: u8 = 1;
const HEADER: usize = 1 + std::mem::size_of::<RoomId>();
const MAX_FRAME: usize = 1024 * 1024;

/// Opaque checkpoint held by the trusted backend for reconnect. Its version
/// describes applied operations and is scoped to one room lifetime.
pub struct ReplicaCursor {
    room: RoomId,
    version: VersionVector,
}

/// Trusted web backend replica. No participant endpoint should own this type
/// or supply its stream. The stream seam assumes trusted in-process peers.
pub struct Replica {
    room: RoomId,
    doc: LoroDoc,
}

#[derive(Debug, thiserror::Error)]
pub enum SyncError {
    #[error(transparent)]
    Room(#[from] RoomError),
    #[error(transparent)]
    Wire(#[from] wire::WireError),
    #[error("unsupported collaboration frame")]
    Schema,
    #[error("collaboration frame exceeds its byte limit")]
    TooLarge,
    #[error("replica delta could not be exported or imported")]
    Delta,
}

impl Room {
    /// Send the gap from the trusted backend's last applied checkpoint.
    /// Without a checkpoint, send updates from the start of the room.
    pub async fn send_updates<W: AsyncWrite + Unpin>(
        &self,
        gates: RoomGates,
        cursor: Option<&ReplicaCursor>,
        writer: &mut W,
    ) -> Result<(), SyncError> {
        self.update_viewer_gates(gates)?;
        let initial = VersionVector::default();
        let version = match cursor {
            Some(cursor) if cursor.room == self.id => &cursor.version,
            Some(_) => return Err(RoomError::WrongRoom.into()),
            None => &initial,
        };
        let delta = self
            .doc
            .export(ExportMode::updates(version))
            .map_err(|_| SyncError::Delta)?;
        if delta.len() > MAX_FRAME - HEADER {
            return Err(SyncError::TooLarge);
        }
        let mut frame = Vec::with_capacity(HEADER + delta.len());
        frame.push(SCHEMA);
        frame.extend_from_slice(&self.id);
        frame.extend_from_slice(&delta);
        wire::write_frame(writer, &frame).await?;
        Ok(())
    }
}

impl Replica {
    pub fn new(room: RoomId, gates: RoomGates) -> Result<Self, RoomError> {
        gates.check()?;
        Ok(Self {
            room,
            doc: LoroDoc::new(),
        })
    }

    pub fn checkpoint(&self) -> ReplicaCursor {
        ReplicaCursor {
            room: self.room,
            version: self.doc.oplog_vv(),
        }
    }

    /// Trusted backend view of the document. Projects for participants must be
    /// separately authorized and must never expose this value or the raw delta.
    pub fn trusted_view(&self, gates: RoomGates) -> Result<LoroValue, RoomError> {
        gates.check()?;
        Ok(self.doc.get_deep_value())
    }

    /// Read one trusted host frame. Discard the stream on framing error or
    /// cancellation. Replayed operations retain their Loro operation IDs.
    pub async fn receive_updates<R: AsyncRead + Unpin>(
        &mut self,
        gates: RoomGates,
        reader: &mut R,
    ) -> Result<bool, SyncError> {
        gates.check()?;
        let Some(frame) = wire::read_packet(reader, MAX_FRAME).await? else {
            return Ok(false);
        };
        if frame.len() <= HEADER || frame[0] != SCHEMA {
            return Err(SyncError::Schema);
        }
        if frame[1..HEADER] != self.room {
            return Err(RoomError::WrongRoom.into());
        }
        self.doc
            .import(&frame[HEADER..])
            .map_err(|_| SyncError::Delta)?;
        Ok(true)
    }
}
