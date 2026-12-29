use serde_json::Value;
use std::{
    env, fs,
    net::{Ipv4Addr, SocketAddrV4},
    os::{
        fd::AsRawFd,
        unix::{
            fs::{FileTypeExt, MetadataExt},
            net::UnixStream,
        },
    },
    path::Path,
    process::{Command, Stdio},
};

const ROOT: &str = "/tmp/rete-wlr-346";
const RUNTIME: &str = "/tmp/rete-wlr-346/runtime";
const UID: u32 = 1000;

pub(super) fn check() -> (f32, f32) {
    assert!(Path::new("/.dockerenv").is_file(), "container required");
    assert!(
        unsafe { libc::getuid() == UID && libc::geteuid() == UID },
        "unexpected fixture UID"
    );
    let mut interfaces = fs::read_dir("/sys/class/net").expect("inspect network isolation");
    assert!(
        matches!(interfaces.next(), Some(Ok(entry)) if entry.file_name() == "lo")
            && interfaces.next().is_none(),
        "loopback-only network required"
    );

    for name in ["DISPLAY", "WAYLAND_SOCKET", "SWAYSOCK"] {
        assert!(env::var_os(name).is_none(), "{name} must be unset");
    }
    let server = crate::build_info::BASE_DEFAULT_SERVER;
    let relay = server.parse::<SocketAddrV4>().expect("invalid fixture relay");
    assert_eq!(relay, SocketAddrV4::new(Ipv4Addr::LOCALHOST, 7383));
    assert_eq!(server, relay.to_string(), "noncanonical fixture relay");
    for (name, expected) in [
        ("RETE_ISOLATED_WLR_TEST", "346"),
        ("XDG_RUNTIME_DIR", RUNTIME),
        ("WAYLAND_DISPLAY", "wayland-1"),
        ("WLR_HEADLESS_OUTPUTS", "2"),
        ("WLR_BACKENDS", "headless"),
        ("WLR_RENDERER", "pixman"),
        ("XDG_SESSION_TYPE", "wayland"),
        ("DBUS_SESSION_BUS_ADDRESS", "unix:path=/tmp/rete-wlr-346/no-portal"),
        ("XDG_DATA_HOME", "/tmp/rete-wlr-346/data"),
        ("XDG_CONFIG_HOME", "/tmp/rete-wlr-346/config"),
        ("RETE_SERVER", server),
        ("CARGO_NET_OFFLINE", "true"),
    ] {
        assert!(env::var(name).as_deref() == Ok(expected), "invalid {name}");
    }
    let coordinates = (
        coordinate("RETE_TEST_CLICK_X", 0.24, 0.26),
        coordinate("RETE_TEST_CLICK_Y", 0.74, 0.76),
    );
    let tmp = metadata(Path::new("/tmp"));
    assert!(tmp.is_dir() && tmp.uid() == 0 && tmp.mode() & 0o1000 != 0);
    let root = owned(Path::new(ROOT));
    assert!(root.is_dir() && root.mode() & 0o022 == 0, "unsafe fixture root");
    for path in [RUNTIME, "/tmp/rete-wlr-346/data", "/tmp/rete-wlr-346/config"] {
        let dir = owned(Path::new(path));
        assert!(dir.is_dir() && dir.mode() & 0o7777 == 0o700, "unsafe fixture directory");
    }
    assert!(matches!(
        fs::symlink_metadata("/tmp/rete-wlr-346/no-portal"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound
    ), "fixture session bus must be unavailable");
    check_config();

    let ipc = env::var("RETE_TEST_SWAY_IPC").expect("missing fixture IPC path");
    let display_pid = compositor_peer(Path::new("/tmp/rete-wlr-346/runtime/wayland-1"));
    let expected_ipc = format!("{RUNTIME}/sway-ipc.{UID}.{display_pid}.sock");
    assert!(ipc == expected_ipc, "unexpected Sway IPC path");
    assert!(compositor_peer(Path::new(&ipc)) == display_pid, "compositor peer mismatch");
    check_outputs(&query(&ipc, "get_outputs"));
    let tree = query(&ipc, "get_tree");
    assert!(tree["type"] == "root", "invalid Sway tree");
    let expected_view = env::var_os("RETE_TEST_IME_COMMITS").map(|commits| {
        let commits = commits.to_str().expect("invalid IME commit encoding");
        let commits: [String; 8] = serde_json::from_str(commits)
            .unwrap_or_else(|_| panic!("invalid IME commit array"));
        assert!(
            commits.iter().map(String::as_str)
                .eq(["각", "닭", "한", "\u{97d3}", "A", "글", "한", "한"]),
            "invalid IME commit samples"
        );
        (view_identity("RETE_TEST_WEV_PID"), view_identity("RETE_TEST_WEV_ID"))
    });
    let mut views = 0;
    check_views(&tree, false, expected_view, &mut views);
    assert!(views == 1, "exactly one wev view required");
    coordinates
}

fn coordinate(name: &str, min: f64, max: f64) -> f32 {
    let value = env::var(name).unwrap_or_else(|_| panic!("missing {name}"));
    assert!(
        matches!(value.split_once('.'), Some(("0", fraction))
            if !fraction.is_empty() && fraction.bytes().all(|byte| byte.is_ascii_digit())),
        "invalid {name}"
    );
    let value: f64 = value.parse().unwrap_or_else(|_| panic!("invalid {name}"));
    assert!((min..=max).contains(&value), "out-of-range {name}");
    value as f32
}

fn metadata(path: &Path) -> fs::Metadata {
    fs::symlink_metadata(path).expect("missing fixture path")
}

fn owned(path: &Path) -> fs::Metadata {
    let meta = metadata(path);
    assert!(meta.uid() == UID, "unexpected fixture path owner");
    meta
}

fn check_config() {
    let path = Path::new("/tmp/rete-wlr-346/config.toml");
    let file = owned(path);
    assert!(file.is_file() && file.mode() & 0o022 == 0 && file.len() <= 1024);
    let source = fs::read_to_string(path).expect("read fixture config");
    let config = source
        .parse::<toml_edit::DocumentMut>()
        .unwrap_or_else(|_| panic!("invalid fixture config"));
    assert!(config.len() == 1 && config["wayland_mode"].as_str() == Some("wlr"));
}

fn compositor_peer(path: &Path) -> libc::pid_t {
    assert!(owned(path).file_type().is_socket(), "fixture socket required");
    let connection = UnixStream::connect(path).expect("connect to fixture compositor");
    let mut peer = libc::ucred { pid: 0, uid: 0, gid: 0 };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    // SO_PEERCRED supplies the kernel's credentials for the connected listener.
    let result = unsafe {
        libc::getsockopt(
            connection.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            std::ptr::from_mut(&mut peer).cast(),
            &mut len,
        )
    };
    assert!(
        result == 0 && len as usize == std::mem::size_of::<libc::ucred>()
            && peer.uid == UID && peer.pid > 0,
        "unexpected fixture compositor credentials"
    );
    peer.pid
}

fn query(ipc: &str, request: &str) -> Value {
    let output = Command::new("timeout")
        .args(["--kill-after=1s", "3s", "swaymsg", "-s", ipc, "-r", "-t", request])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .expect("run fixture Sway query");
    assert!(output.status.success(), "fixture Sway query failed");
    serde_json::from_slice(&output.stdout).unwrap_or_else(|_| panic!("invalid Sway reply"))
}

fn rect(value: &Value, x: i64, width: i64, height: i64) -> bool {
    value["x"] == x && value["y"] == 0 && value["width"] == width && value["height"] == height
}

fn check_outputs(reply: &Value) {
    let outputs = reply.as_array().expect("expected Sway outputs");
    assert!(outputs.len() == 2, "expected two Sway outputs");
    for (name, x, width, height, scale) in [
        ("HEADLESS-1", 0, 1280, 720, 1),
        ("HEADLESS-2", 1280, 540, 960, 2),
    ] {
        let output = outputs.iter().find(|output| output["name"] == name)
            .expect("missing fixture output");
        assert!(
            output["active"] == true
                && output["scale"].as_f64() == Some(scale as f64)
                && output["transform"] == "normal"
                && rect(&output["rect"], x, width, height)
                && output["current_mode"]["width"] == width * scale
                && output["current_mode"]["height"] == height * scale,
            "unexpected layout for {name}"
        );
    }
}

fn view_identity(name: &str) -> u64 {
    env::var(name).ok().and_then(|value| value.parse().ok())
        .filter(|&value| value > 0).unwrap_or_else(|| panic!("invalid {name}"))
}

fn check_views(node: &Value, portrait: bool, expected_view: Option<(u64, u64)>, views: &mut usize) {
    let portrait = if node["type"] == "output" {
        node["name"] == "HEADLESS-2" && rect(&node["rect"], 1280, 540, 960)
    } else {
        portrait
    };
    if ["app_id", "pid", "window", "shell"].iter().any(|&key| !node[key].is_null()) {
        assert!(
            portrait && node["app_id"] == "wev" && node["shell"] == "xdg_shell"
                && rect(&node["rect"], 1280, 540, 960),
            "unexpected view in fixture tree"
        );
        if let Some((pid, id)) = expected_view {
            assert!(
                node["pid"].as_u64() == Some(pid) && node["id"].as_u64() == Some(id)
                    && node["focused"] == true && node["fullscreen_mode"] == 1,
                "unexpected wev identity, focus, or fullscreen mode"
            );
        }
        *views += 1;
    }
    for children in ["nodes", "floating_nodes"] {
        for child in node[children].as_array().expect("invalid Sway tree children") {
            check_views(child, portrait, expected_view, views);
        }
    }
}
