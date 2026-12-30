use std::env;
use std::fs;
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::path::Path;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use rete_proto::session::MouseButton;
use tokio::sync::watch;

use super::{InputEvent, Ordering, PrivacyState, ProtectedInput, display, key, status};
use crate::host::input::InjectorThread;
use crate::host::virtual_display::update_input_protection;

#[path = "x11_release_probe.rs"]
mod probe;

const UID: u32 = 1000;
const AUTHORITY: &str = "/tmp/rete-x11-lab/authority";
const SOCKET: &str = "/tmp/.X11-unix/X97";
const LOCK: &str = "/tmp/.X97-lock";
const XVFB: &str = "/usr/bin/Xvfb";

fn guard() -> libc::pid_t {
    for (name, required) in [
        ("RETE_X11_RELEASE_LAB", "isolated-v1"),
        ("DISPLAY", ":97"),
        ("XAUTHORITY", AUTHORITY),
    ] {
        assert!(env::var(name).as_deref() == Ok(required), "invalid {name}");
    }
    for name in ["TERM", "WAYLAND_DISPLAY", "WAYLAND_SOCKET"] {
        assert!(env::var_os(name).is_none(), "{name} must be unset");
    }
    // SAFETY: getuid and geteuid take no arguments and read the caller's IDs.
    assert!(unsafe { libc::getuid() == UID && libc::geteuid() == UID });
    assert!(fs::symlink_metadata("/.dockerenv").is_ok_and(|metadata| metadata.is_file()), "Docker guest required");
    let interfaces = fs::read_to_string("/proc/net/dev").expect("read network interfaces");
    assert!(
        interfaces
            .lines()
            .skip(2)
            .filter_map(|line| line.split_once(':').map(|(name, _)| name.trim()))
            .eq(["lo"]),
        "guest must have only loopback"
    );

    let mut interfaces = fs::read_dir("/sys/class/net").expect("list network interfaces");
    assert!(interfaces.next().unwrap().unwrap().file_name() == "lo" && interfaces.next().is_none());

    let pid = env::var("RETE_XVFB_PID").expect("Xvfb PID required");
    assert!(pid.bytes().all(|byte| byte.is_ascii_digit()));
    let pid: libc::pid_t = pid.parse().expect("decimal Xvfb PID required");
    assert!(pid > 1);
    let process = format!("/proc/{pid}");
    let metadata = |path| fs::symlink_metadata(path).expect("read lab path metadata");
    assert_eq!(metadata(process.as_str()).uid(), UID);
    let credentials = fs::read_to_string(format!("{process}/status")).expect("read Xvfb status");
    assert!(credentials.lines().any(|line| line
        .strip_prefix("Uid:")
        .is_some_and(|ids| ids.split_whitespace().eq(["1000"; 4]))));
    assert!(
        fs::read_link(format!("{process}/exe")).expect("read Xvfb executable") == Path::new(XVFB)
    );
    let command = fs::read(format!("{process}/cmdline")).expect("read Xvfb arguments");
    let args = command
        .strip_suffix(&[0])
        .expect("read complete Xvfb arguments");
    assert!(args.split(|byte| *byte == 0).eq([
        XVFB, ":97", "-nolisten", "tcp", "-screen", "0", "640x480x24", "-auth", AUTHORITY,
    ].map(str::as_bytes)));

    let directory = metadata("/tmp/rete-x11-lab");
    assert!(directory.is_dir() && directory.uid() == UID && directory.mode() & 0o7777 == 0o700);
    let socket = metadata(SOCKET);
    assert!(socket.file_type().is_socket() && socket.uid() == UID);
    let lock = metadata(LOCK);
    assert!(lock.is_file() && lock.uid() == UID);
    let lock_pid = fs::read_to_string(LOCK).expect("read Xvfb lock");
    assert_eq!(lock_pid.trim().parse::<libc::pid_t>().ok(), Some(pid));
    guard_socket_owner(&process);
    pid
}

fn guard_socket_owner(process: &str) {
    let descriptors: Vec<_> = fs::read_dir(format!("{process}/fd"))
        .expect("list Xvfb descriptors")
        .map(|entry| fs::read_link(entry.expect("read Xvfb descriptor").path()))
        .filter_map(Result::ok)
        .collect();
    let sockets = fs::read_to_string("/proc/net/unix").expect("read Unix socket table");
    let abstract_socket = format!("@{SOCKET}");
    let mut found = false;
    for line in sockets.lines().skip(1) {
        let fields: Vec<_> = line.split_whitespace().collect();
        if let [_, _, _, "00010000", "0001", "01", inode, path] = fields.as_slice()
            && (*path == SOCKET || *path == abstract_socket.as_str())
        {
            let descriptor = format!("socket:[{inode}]");
            assert!(descriptors.iter().any(|fd| fd.as_path() == Path::new(&descriptor)));
            found |= *path == SOCKET;
        }
    }
    assert!(found, "Xvfb must own the private X11 listener");
}

fn wait_for(message: &str, ready: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !ready() {
        assert!(Instant::now() < deadline, "{message}");
        thread::sleep(Duration::from_millis(5));
    }
}

fn press(worker: &mut InjectorThread, ticket: ProtectedInput) {
    probe::validate_injector_start();
    worker.handle_protected(
        vec![
            key("KeyA", true),
            InputEvent::MouseButton {
                button: MouseButton::Left,
                down: true,
            },
        ],
        &[display()],
        Some(ticket),
    );
    assert!(worker.tx.is_some(), "input worker did not accept the batch");
    wait_for("input batch did not drain", || {
        worker.shared.queued.load(Ordering::Acquire) == 0
    });
}

#[test]
#[ignore = "requires the coordinator's disposable, isolated Xvfb Docker guest"]
fn isolated_x11_protection_releases_held_controls() {
    let observer = probe::Probe::open();
    observer.quiet();
    probe::validate_injector_start();
    let mut worker = InjectorThread::new();
    let (sender, changes) = watch::channel(status(PrivacyState::Starting));
    let ticket = || ProtectedInput::new(&changes, changes.borrow().input_epoch);
    let set = |state| sender.send_modify(|old| {
        update_input_protection(old, status(state));
    });

    press(&mut worker, ticket());
    observer.quiet();
    set(PrivacyState::ScreenOnly);
    press(&mut worker, ticket());
    observer.quiet();

    set(PrivacyState::On);
    let stale = ticket();
    let previously_authorized = ticket();
    press(&mut worker, ticket());
    observer.wait(true, true);

    set(PrivacyState::ScreenOnly);
    press(&mut worker, previously_authorized);
    observer.wait(false, false);
    observer.quiet();
    press(&mut worker, ticket());
    observer.quiet();

    set(PrivacyState::On);
    press(&mut worker, stale);
    observer.quiet();
    press(&mut worker, ticket());
    observer.wait(true, true);

    let stale = ticket();
    set(PrivacyState::Starting);
    set(PrivacyState::On);
    press(&mut worker, stale);
    observer.wait(false, false);
    observer.quiet();
    press(&mut worker, ticket());
    observer.wait(true, true);

    let running = Arc::clone(&worker.shared);
    worker.cancel();
    worker.cancel();
    wait_for("cancelled input worker did not exit", || Arc::strong_count(&running) == 2);
    observer.wait(false, false);
    observer.quiet();
    drop(worker);

    probe::validate_injector_start();
    let mut worker = InjectorThread::new();
    press(&mut worker, ticket());
    observer.wait(true, true);
    let running = Arc::clone(&worker.shared);
    drop(worker);
    wait_for("dropped input worker did not exit", || Arc::strong_count(&running) == 1);
    observer.wait(false, false);
    observer.finish();
}
