use quinn::{Connection, ReadError, RecvStream, SendStream, VarInt};
use rete_link::lanes::open_lane;
use rete_proto::files::reset;
use rete_proto::{SessionHeader, SessionLane};

const BUFFER_LEN: usize = 16 * 1024;

pub(super) struct FileDirection<'a> {
    source: &'a Connection,
    destination: &'a Connection,
    session_id: u64,
}

impl<'a> FileDirection<'a> {
    pub(super) fn new(
        source: &'a Connection,
        destination: &'a Connection,
        session_id: u64,
    ) -> Self {
        Self {
            source,
            destination,
            session_id,
        }
    }

    pub(super) async fn open(&self, lane: SessionLane) -> (SendStream, RecvStream) {
        let (send, recv) = tokio::join!(
            open_lane(self.source, self.session_id, lane),
            self.destination.accept_uni(),
        );
        let mut recv = recv.unwrap();
        let mut header = [0; SessionHeader::LEN];
        recv.read_exact(&mut header).await.unwrap();
        assert_eq!(
            SessionHeader::decode(&header).unwrap(),
            SessionHeader::new(self.session_id, lane)
        );
        (send.unwrap(), recv)
    }

    pub(super) async fn transfer(&self, wire_len: u64, wire_limit: u64) {
        let (mut send, mut recv) = self.open(SessionLane::File).await;
        let delivered = wire_len.min(wire_limit);
        exchange(&mut send, &mut recv, delivered).await;

        if wire_len > wire_limit {
            // First drain the entire legal prefix. An over-limit read batch
            // can be discarded in full by the relay.
            let code = VarInt::from_u32(reset::RELAY_LIMIT);
            let mut extra = [0];
            let (stopped, terminal) = tokio::join!(
                async {
                    write_pattern(&mut send, delivered, wire_len).await;
                    send.stopped().await
                },
                recv.read(&mut extra),
            );
            assert_eq!(stopped.unwrap(), Some(code));
            assert!(
                matches!(terminal, Err(ReadError::Reset(actual)) if actual == code),
                "expected relay-limit reset after {delivered} bytes, got {terminal:?}"
            );
        } else {
            send.finish().unwrap();
            assert_eq!(recv.read(&mut [0]).await.unwrap(), None, "trailing bytes");
        }
    }

    pub(super) async fn cancel(&self) {
        let (mut send, mut recv) = self.open(SessionLane::File).await;
        exchange(&mut send, &mut recv, 257).await;

        // Leave the sender open and idle so cancellation must propagate
        // without another write or FIN.
        let code = VarInt::from_u32(reset::CANCELLED);
        recv.stop(code).unwrap();
        assert_eq!(send.stopped().await.unwrap(), Some(code));
    }
}

// The broker sees opaque bytes. Model the full wire length, generating and
// checking the stream independently of transport chunk boundaries.
fn byte_at(offset: u64) -> u8 {
    let mixed = (offset ^ (offset >> 16)).wrapping_mul(0x9e37_79b9_7f4a_7c15);
    (mixed >> 56) as u8
}

async fn exchange(send: &mut SendStream, recv: &mut RecvStream, len: u64) {
    tokio::join!(write_pattern(send, 0, len), verify_pattern(recv, len));
}

async fn write_pattern(send: &mut SendStream, mut offset: u64, end: u64) {
    let mut buffer = [0; BUFFER_LEN];
    while offset < end {
        let len = (end - offset).min(BUFFER_LEN as u64) as usize;
        for (index, byte) in buffer[..len].iter_mut().enumerate() {
            *byte = byte_at(offset + index as u64);
        }
        send.write_all(&buffer[..len])
            .await
            .unwrap_or_else(|err| panic!("write failed at wire offset {offset}: {err}"));
        offset += len as u64;
    }
}

async fn verify_pattern(recv: &mut RecvStream, end: u64) {
    let mut buffer = [0; BUFFER_LEN];
    let mut offset = 0;
    while offset < end {
        let len = (end - offset).min(BUFFER_LEN as u64) as usize;
        let read = recv
            .read(&mut buffer[..len])
            .await
            .unwrap_or_else(|err| panic!("read failed at wire offset {offset}: {err}"))
            .unwrap_or_else(|| panic!("early EOF at wire offset {offset}, expected {end} bytes"));
        assert!(read > 0);
        for (index, &byte) in buffer[..read].iter().enumerate() {
            let position = offset + index as u64;
            assert_eq!(byte, byte_at(position), "wire byte at offset {position}");
        }
        offset += read as u64;
    }
}
