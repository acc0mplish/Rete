use std::cell::Cell;
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};
use std::{fs, mem, thread};
use x11rb::connection::Connection;
use x11rb::protocol::Event;
use x11rb::protocol::xproto::{ConnectionExt, CreateWindowAux, EventMask, InputFocus, KeyButMask, WindowClass};
use x11rb::rust_connection::{DefaultStream, PollMode, RustConnection, Stream};
use x11rb::utils::RawFdContainer;

use super::{AUTHORITY, SOCKET, UID, guard};

const COOKIE: &[u8] = b"MIT-MAGIC-COOKIE-1";
const KEY: u8 = 38;
const RELEASED: [bool; 2] = [false; 2];
const LIMIT: Duration = Duration::from_secs(2);
const QUIET: Duration = Duration::from_millis(250);

fn field<'a>(bytes: &mut &'a [u8]) -> &'a [u8] {
    let (prefix, rest) = bytes.split_at(2);
    let size = u16::from_be_bytes([prefix[0], prefix[1]]);
    let (value, rest) = rest.split_at(usize::from(size));
    *bytes = rest;
    value
}

fn guarded_socket() -> (UnixStream, Vec<u8>) {
    let pid = guard();
    let auth = fs::symlink_metadata(AUTHORITY).expect("read private Xauthority metadata");
    assert!(auth.is_file() && auth.uid() == UID && auth.mode() & 0o7777 == 0o600);
    assert!(auth.len() <= 1024);
    let bytes = fs::read(AUTHORITY).expect("read private Xauthority");
    let (family, mut entry) = bytes.split_at(2);
    assert!(family == [1, 0] || family == [255, 255], "local authority required");
    let _address = field(&mut entry);
    assert!(field(&mut entry) == b"97" && field(&mut entry) == COOKIE);
    let cookie = field(&mut entry);
    assert!(cookie.len() == 16 && entry.is_empty(), "one lab cookie required");

    let stream = UnixStream::connect(SOCKET).expect("connect to lab socket");
    // SO_PEERCRED binds the filesystem socket to the checked server before X11 setup.
    let mut peer: libc::ucred = unsafe { mem::zeroed() };
    let mut len = mem::size_of_val(&peer) as libc::socklen_t;
    let result = unsafe {
        libc::getsockopt(stream.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED,
            (&mut peer as *mut libc::ucred).cast(), &mut len)
    };
    assert!(result == 0 && len as usize == mem::size_of_val(&peer));
    assert!(peer.pid == pid && peer.uid == UID, "unexpected X11 socket peer");
    (stream, cookie.to_vec())
}

pub(super) fn validate_injector_start() {
    drop(guarded_socket());
}

struct LabStream(DefaultStream, Cell<Instant>);

impl Stream for LabStream {
    fn poll(&self, mode: PollMode) -> io::Result<()> {
        let mut fd = libc::pollfd { fd: self.0.as_raw_fd(), events: 0, revents: 0 };
        if mode.readable() { fd.events |= libc::POLLIN; }
        if mode.writable() { fd.events |= libc::POLLOUT; }
        loop {
            let left = self.1.get().saturating_duration_since(Instant::now());
            if left.is_zero() { return Err(io::ErrorKind::TimedOut.into()); }
            match unsafe { libc::poll(&mut fd, 1, left.as_millis().max(1) as i32) } {
                1 => return Ok(()),
                0 => continue,
                _ => {
                    let error = io::Error::last_os_error();
                    if error.kind() != io::ErrorKind::Interrupted { return Err(error); }
                }
            }
        }
    }
    fn read(&self, buf: &mut [u8], fds: &mut Vec<RawFdContainer>) -> io::Result<usize> {
        self.0.read(buf, fds)
    }
    fn write(&self, buf: &[u8], fds: &mut Vec<RawFdContainer>) -> io::Result<usize> {
        self.0.write(buf, fds)
    }
}

pub(super) struct Probe {
    conn: RustConnection<LabStream>,
    window: u32,
    observed: Cell<[bool; 2]>,
}

impl Probe {
    pub(super) fn open() -> Self {
        let (socket, cookie) = guarded_socket();
        let (stream, _) = DefaultStream::from_unix_stream(socket).expect("configure lab socket");
        let stream = LabStream(stream, Cell::new(Instant::now() + LIMIT));
        let conn = RustConnection::connect_to_stream_with_auth_info(stream, 0, COOKIE.to_vec(), cookie)
            .unwrap_or_else(|_| panic!("lab X11 setup failed"));
        let screens = &conn.setup().roots;
        assert!(screens.len() == 1);
        let screen = &screens[0];
        assert!((screen.width_in_pixels, screen.height_in_pixels, screen.root_depth) == (640, 480, 24));
        let window = conn.generate_id().unwrap();
        let mask = EventMask::KEY_PRESS | EventMask::KEY_RELEASE | EventMask::BUTTON_PRESS | EventMask::BUTTON_RELEASE;
        let attrs = CreateWindowAux::new().event_mask(mask).override_redirect(1).background_pixel(screen.black_pixel);
        conn.create_window(0, window, screen.root, 0, 0, 640, 480, 0, WindowClass::INPUT_OUTPUT, 0, &attrs)
            .unwrap().check().unwrap();
        conn.map_window(window).unwrap().check().unwrap();
        conn.set_input_focus(InputFocus::PARENT, window, x11rb::CURRENT_TIME).unwrap().check().unwrap();
        conn.warp_pointer(0_u32, window, 0, 0, 0, 0, 320, 240).unwrap().check().unwrap();
        let probe = Self { conn, window, observed: Cell::new(RELEASED) };
        probe.quiet();
        probe
    }

    fn sample(&self, expected: [bool; 2], deadline: Instant) -> [bool; 2] {
        self.conn.stream().1.set(deadline);
        let focus = self.conn.get_input_focus().unwrap().reply().unwrap();
        assert!(focus.focus == self.window, "lab window lost focus");
        let keys = self.conn.query_keymap().unwrap().reply().unwrap();
        let pointer = self.conn.query_pointer(self.window).unwrap().reply().unwrap();
        assert!(pointer.same_screen && pointer.child == 0 &&
            (0..640).contains(&pointer.win_x) && (0..480).contains(&pointer.win_y));
        loop {
            assert!(Instant::now() < deadline, "lab observation timed out");
            let Some(event) = self.conn.poll_for_event().unwrap() else { break };
            let (index, down, window, response_type) = match event {
                Event::KeyPress(e) if e.detail == KEY => (0, true, e.event, e.response_type),
                Event::KeyRelease(e) if e.detail == KEY => (0, false, e.event, e.response_type),
                Event::ButtonPress(e) if e.detail == 1 => (1, true, e.event, e.response_type),
                Event::ButtonRelease(e) if e.detail == 1 => (1, false, e.event, e.response_type),
                _ => continue,
            };
            let mut observed = self.observed.get();
            assert!(window == self.window && response_type & 0x80 == 0);
            assert!(down == expected[index] && down != observed[index], "unexpected lab input transition");
            observed[index] = down;
            self.observed.set(observed);
        }
        [
            keys.keys[usize::from(KEY / 8)] & (1 << (KEY % 8)) != 0,
            u16::from(pointer.mask) & u16::from(KeyButMask::BUTTON1) != 0,
        ]
    }

    pub(super) fn wait(&self, key_down: bool, button_down: bool) {
        let expected = [key_down, button_down];
        let deadline = Instant::now() + LIMIT;
        while Instant::now() < deadline {
            if self.sample(expected, deadline) == expected && self.observed.get() == expected {
                return;
            }
            thread::sleep(Duration::from_millis(5));
        }
        panic!("lab input transition timed out");
    }

    pub(super) fn quiet(&self) {
        assert!(self.observed.get() == RELEASED, "lab input must already be released");
        let end = Instant::now() + QUIET;
        loop {
            assert!(self.sample(RELEASED, end + LIMIT) == RELEASED, "lab input is down");
            if Instant::now() >= end { break; }
            thread::sleep(Duration::from_millis(5));
        }
    }

    pub(super) fn finish(self) {
        self.quiet();
    }
}
