//! TCP stream carrier for the relay QUIC socket: each connection exchanges an
//! 8-byte `RETE443\x01` preface and then frames packets with a 2-byte big-endian
//! length (1..=1500).

use std::io;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use quinn::AsyncUdpSocket;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::sync::mpsc;

use super::{Hub, pair};

const PREFACE: &[u8; 8] = b"RETE443\x01";
const PREFACE_TIMEOUT: Duration = Duration::from_secs(5);
const IDLE_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_PACKET: usize = 1500;

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn timed_out(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::TimedOut, message)
}

async fn read_frame<R: AsyncRead + Unpin>(reader: &mut R) -> io::Result<Vec<u8>> {
    let mut len = [0u8; 2];
    reader.read_exact(&mut len).await?;
    let len = u16::from_be_bytes(len) as usize;
    if !(1..=MAX_PACKET).contains(&len) {
        return Err(invalid("TCP relay frame length out of range"));
    }
    let mut packet = vec![0u8; len];
    reader.read_exact(&mut packet).await?;
    Ok(packet)
}

async fn write_frame<W: AsyncWrite + Unpin>(writer: &mut W, packet: &[u8]) -> io::Result<()> {
    if !(1..=MAX_PACKET).contains(&packet.len()) {
        return Err(invalid("TCP relay frame length out of range"));
    }
    let mut frame = [0u8; 2 + MAX_PACKET];
    frame[..2].copy_from_slice(&(packet.len() as u16).to_be_bytes());
    frame[2..2 + packet.len()].copy_from_slice(packet);
    writer.write_all(&frame[..2 + packet.len()]).await
}

/// Client side: connect, set TCP_NODELAY and exchange the preface within 5s,
/// then drive a private QUIC socket with one owned background pump. The pump
/// fails only this socket when the carrier ends.
pub async fn connect(peer: SocketAddr) -> io::Result<Arc<dyn AsyncUdpSocket>> {
    let (stream, local) = tokio::time::timeout(PREFACE_TIMEOUT, async {
        let mut stream = TcpStream::connect(peer).await?;
        stream.set_nodelay(true)?;
        let local = stream.local_addr()?;
        stream.write_all(PREFACE).await?;
        let mut echo = [0u8; PREFACE.len()];
        stream.read_exact(&mut echo).await?;
        if &echo != PREFACE {
            return Err(invalid("bad RETE443 preface echo"));
        }
        Ok::<_, io::Error>((stream, local))
    })
    .await
    .map_err(|_| timed_out("TCP relay preface timed out"))??;

    let (socket, hub) = pair(local);
    let outbound = hub
        .register(peer)
        .ok_or_else(|| io::Error::new(io::ErrorKind::ConnectionRefused, "peer not registered"))?;
    let (reader, writer) = stream.into_split();
    tokio::spawn(async move {
        let _ = run(reader, writer, peer, hub.clone(), outbound).await;
        hub.fail();
    });
    Ok(socket)
}

/// Server side: verify and echo the preface, register `peer`, then relay frames
/// between the TCP stream and `hub` until EOF, error or `hub.closed()`. The
/// registration is removed on every exit; the shared hub is never failed here.
pub(super) async fn serve(stream: TcpStream, peer: SocketAddr, hub: Hub) -> io::Result<()> {
    let _ = stream.set_nodelay(true);
    let mut stream = stream;
    tokio::time::timeout(PREFACE_TIMEOUT, async {
        let mut preface = [0u8; PREFACE.len()];
        stream.read_exact(&mut preface).await?;
        if &preface != PREFACE {
            return Err(invalid("bad RETE443 preface"));
        }
        stream.write_all(PREFACE).await?;
        Ok::<_, io::Error>(())
    })
    .await
    .map_err(|_| timed_out("TCP relay preface timed out"))??;

    let outbound = hub
        .register(peer)
        .ok_or_else(|| io::Error::new(io::ErrorKind::ConnectionRefused, "peer not registered"))?;
    let (reader, writer) = stream.into_split();
    run(reader, writer, peer, hub, outbound).await
}

struct Registration {
    hub: Hub,
    peer: SocketAddr,
}

impl Drop for Registration {
    fn drop(&mut self) {
        self.hub.remove(self.peer);
    }
}

/// Common pump for both sides: one task owns the reader, writer and drop guard,
/// so dropping either the socket or the task releases the peer registration.
async fn run(
    mut reader: OwnedReadHalf,
    mut writer: OwnedWriteHalf,
    peer: SocketAddr,
    hub: Hub,
    mut outbound: mpsc::Receiver<Vec<u8>>,
) -> io::Result<()> {
    let _registration = Registration {
        hub: hub.clone(),
        peer,
    };
    tokio::select! {
        result = read_loop(&mut reader, peer, &hub) => result,
        result = write_loop(&mut writer, &mut outbound) => result,
        _ = hub.closed() => Ok(()),
    }
}

async fn read_loop(reader: &mut OwnedReadHalf, peer: SocketAddr, hub: &Hub) -> io::Result<()> {
    loop {
        let frame = tokio::time::timeout(IDLE_TIMEOUT, read_frame(reader))
            .await
            .map_err(|_| timed_out("TCP relay frame read timed out"))??;
        let delivered = tokio::time::timeout(IDLE_TIMEOUT, hub.receive(peer, frame))
            .await
            .map_err(|_| timed_out("TCP relay frame delivery timed out"))?;
        if !delivered {
            return Ok(());
        }
    }
}

async fn write_loop(
    writer: &mut OwnedWriteHalf,
    outbound: &mut mpsc::Receiver<Vec<u8>>,
) -> io::Result<()> {
    while let Some(packet) = outbound.recv().await {
        tokio::time::timeout(IDLE_TIMEOUT, write_frame(writer, &packet))
            .await
            .map_err(|_| timed_out("TCP relay frame write timed out"))??;
    }
    Ok(())
}

#[cfg(test)]
#[path = "io_stream_tests.rs"]
mod tests;
