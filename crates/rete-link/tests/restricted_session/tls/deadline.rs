use std::io::{self, Read, Write};
use std::net::TcpStream;
use std::os::fd::AsRawFd;
use std::time::{Duration, Instant};

pub(super) struct DeadlineStream {
    socket: TcpStream,
    deadline: Instant,
    handshake: Option<Instant>,
}

impl DeadlineStream {
    pub(super) fn new(socket: TcpStream, deadline: Instant) -> Self {
        socket.set_nodelay(true).expect("configure fixture TCP latency");
        Self { socket, deadline, handshake: None }
    }

    pub(super) fn begin_handshake(&mut self, deadline: Instant) {
        assert!(self.handshake.is_none());
        self.handshake = Some(deadline);
    }

    pub(super) fn end_handshake(&mut self) {
        self.check_handshake();
        self.handshake = None;
    }

    pub(super) fn abort(&self) {
        let linger = libc::linger { l_onoff: 1, l_linger: 0 };
        // SAFETY: setsockopt writes the live linger struct with its exact size.
        unsafe {
            libc::setsockopt(
                self.socket.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_LINGER,
                (&linger as *const libc::linger).cast(),
                std::mem::size_of::<libc::linger>() as libc::socklen_t,
            );
        }
    }

    pub(super) fn check_handshake(&self) {
        assert!(self.handshake.is_some(), "missing TLS handshake deadline");
        self.time_left().expect("TLS handshake deadline");
    }

    fn time_left(&self) -> io::Result<Duration> {
        budget(self.deadline, self.handshake, Instant::now())
    }
}

pub(super) fn remaining(deadline: Instant) -> io::Result<Duration> {
    budget(deadline, None, Instant::now())
}

fn budget(total: Instant, handshake: Option<Instant>, now: Instant) -> io::Result<Duration> {
    let limit = total.min(handshake.unwrap_or(total));
    limit.checked_duration_since(now)
        .filter(|duration| !duration.is_zero())
        .ok_or_else(|| io::ErrorKind::TimedOut.into())
}

impl Read for DeadlineStream {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.socket.set_read_timeout(Some(self.time_left()?))?;
        self.socket.read(buffer)
    }
}

impl Write for DeadlineStream {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        self.socket.set_write_timeout(Some(self.time_left()?))?;
        self.socket.write(buffer)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.socket.set_write_timeout(Some(self.time_left()?))?;
        self.socket.flush()
    }
}

#[test]
fn handshake_budget_never_renews_or_extends_socket_lifetime() {
    let start = Instant::now();
    let total = start + Duration::from_secs(15);
    let handshake = start + Duration::from_secs(10);
    let tick = Duration::from_nanos(1);
    assert_eq!(budget(total, Some(handshake), handshake - tick).unwrap(), tick);
    for now in [handshake, handshake + tick] {
        assert_eq!(budget(total, Some(handshake), now).unwrap_err().kind(), io::ErrorKind::TimedOut);
    }
    assert_eq!(budget(total, None, handshake).unwrap(), Duration::from_secs(5));
    assert_eq!(budget(total, Some(total + tick), total - tick).unwrap(), tick);
    assert_eq!(budget(total, Some(total + tick), total).unwrap_err().kind(), io::ErrorKind::TimedOut);
}
