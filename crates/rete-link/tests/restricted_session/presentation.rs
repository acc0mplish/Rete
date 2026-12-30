use std::ffi::OsStr;
use std::io;
use std::mem::size_of;
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::net::UnixStream as StdUnixStream;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

const TRUSTED_CORPUS: &str = "f987f9424e793168ab51742934da9cb6f81068fa52c35d9f4935034000d003f2";

pub(crate) fn enabled() -> bool {
    let mode = std::env::var_os("RETE_SESSION_PRESENTATION");
    match mode.as_deref() {
        None => false,
        Some(value) if value.is_empty() => false,
        Some(value) if value == OsStr::new("isolated-v1") => {
            assert!(
                std::env::var_os("RETE_SESSION_CORPUS_SHA256").as_deref()
                    == Some(OsStr::new(TRUSTED_CORPUS)),
                "presentation corpus digest mismatch"
            );
            true
        }
        Some(_) => panic!("invalid presentation mode"),
    }
}

pub(crate) struct Presentation(UnixStream);

impl Presentation {
    pub(crate) fn attach(uid: u32) -> Self {
        assert!(uid == 1000, "presentation requires the lab UID");
        // SAFETY: fcntl duplicates stdin without taking ownership of it.
        let fd = unsafe { libc::fcntl(libc::STDIN_FILENO, libc::F_DUPFD_CLOEXEC, 3) };
        assert!(fd >= 0, "presentation stdin unavailable");
        // SAFETY: the successful fcntl returned a new descriptor owned by this socket.
        let socket = unsafe { StdUnixStream::from_raw_fd(fd) };
        assert!(
            socket.local_addr().is_ok_and(|addr| addr.is_unnamed())
                && socket.peer_addr().is_ok_and(|addr| addr.is_unnamed()),
            "presentation requires a connected unnamed Unix socket"
        );
        verify_peer(socket.as_raw_fd(), uid);
        socket.set_nonblocking(true).expect("cannot configure presentation socket");
        Self(UnixStream::from_std(socket).expect("cannot register presentation socket"))
    }

    pub(crate) async fn present(&mut self, generation: u8, side: u16, payload: &[u8]) {
        assert!((1..=30_000).contains(&payload.len()), "invalid presentation payload length");
        let header = header(b'D', generation, side);
        let mut frame = Vec::with_capacity(8 + payload.len());
        frame.extend_from_slice(&header);
        frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        frame.extend_from_slice(payload);
        self.exchange(header, &frame).await;
    }

    pub(crate) async fn point(&mut self, generation: u8, side: u16, x: f32, y: f32) {
        let header = header(b'I', generation, side);
        let quadrant = generation - 1;
        let x = coordinate(side, x, quadrant & 1 != 0);
        let y = coordinate(side, y, quadrant & 2 != 0);
        let mut frame = [0; 8];
        frame[..4].copy_from_slice(&header);
        frame[4..6].copy_from_slice(&x.to_be_bytes());
        frame[6..].copy_from_slice(&y.to_be_bytes());
        self.exchange(header, &frame).await;
    }

    // The round and trial timeouts bound every nonblocking exchange.
    async fn exchange(&mut self, header: [u8; 4], frame: &[u8]) {
        self.check_no_pending_bytes();
        self.0.write_all(frame).await.expect("presentation write failed");
        let mut ack = [0; 4];
        self.0.read_exact(&mut ack).await.expect("presentation ACK read failed");
        assert!(ack == header, "presentation ACK mismatch");
        self.check_no_pending_bytes();
    }

    fn check_no_pending_bytes(&self) {
        let mut byte = 0u8;
        // SAFETY: recv can write at most one byte to the live buffer and never blocks.
        let received = unsafe {
            libc::recv(
                self.0.as_raw_fd(),
                (&mut byte as *mut u8).cast(),
                1,
                libc::MSG_DONTWAIT | libc::MSG_PEEK,
            )
        };
        assert!(
            received == 0
                || (received == -1 && io::Error::last_os_error().kind() == io::ErrorKind::WouldBlock),
            "unexpected presentation socket data"
        );
    }
}

fn verify_peer(fd: RawFd, uid: u32) {
    let mut kind: libc::c_int = 0;
    let mut kind_len = size_of::<libc::c_int>() as libc::socklen_t;
    let mut peer = libc::ucred { pid: 0, uid: 0, gid: 0 };
    let mut peer_len = size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: each getsockopt buffer has the exact size and type of the requested Linux option.
    unsafe {
        assert!(
            libc::getsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_TYPE,
                (&mut kind as *mut libc::c_int).cast(),
                &mut kind_len,
            ) == 0
                && kind_len as usize == size_of::<libc::c_int>()
                && kind == libc::SOCK_STREAM,
            "presentation requires a stream socket"
        );
        assert!(
            libc::getsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                (&mut peer as *mut libc::ucred).cast(),
                &mut peer_len,
            ) == 0
                && peer_len as usize == size_of::<libc::ucred>()
                && peer.pid > 0
                && peer.pid == libc::getppid()
                && peer.uid == uid,
            "presentation socket peer must be the same-UID parent"
        );
    }
}

fn header(tag: u8, generation: u8, side: u16) -> [u8; 4] {
    assert!((1..=4).contains(&generation) && matches!(side, 64 | 256), "invalid presentation round");
    let [high, low] = side.to_be_bytes();
    [tag, generation, high, low]
}

fn coordinate(side: u16, value: f32, far: bool) -> u16 {
    assert!(value == if far { 0.75 } else { 0.25 }, "incorrect presentation coordinate");
    (f32::from(side) * value) as u16
}

#[test]
fn presentation_header_and_coordinates() {
    assert_eq!(header(b'D', 1, 64), [b'D', 1, 0, 64]);
    assert_eq!(header(b'I', 4, 256), [b'I', 4, 1, 0]);
    for side in [64, 256] {
        assert_eq!(coordinate(side, 0.25, false), side / 4);
        assert_eq!(coordinate(side, 0.75, true), side * 3 / 4);
    }
}

#[test]
#[should_panic(expected = "incorrect presentation coordinate")]
fn presentation_rejects_wrong_quadrant() {
    coordinate(64, 0.75, false);
}
