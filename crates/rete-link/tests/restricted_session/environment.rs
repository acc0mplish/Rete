use crate::report::Carrier;
use std::fs;
use std::io;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, UdpSocket};
use std::time::Duration;

pub(crate) fn require_isolation(carrier: Carrier) -> u32 {
    assert!(
        std::env::var("RETE_SESSION_LAB").as_deref() == Ok(carrier.name()),
        "matching RETE_SESSION_LAB opt-in required"
    );
    let status = read_proc("/proc/self/status");
    let mut uids = status_field(&status, "Uid:").split_whitespace().map(|value| {
        value.parse::<u32>().ok().filter(|uid| *uid != 0)
            .expect("all process UIDs must be non-root")
    });
    uids.next().expect("real UID missing");
    let effective = uids.next().expect("effective UID missing");
    uids.next().expect("saved UID missing");
    assert!(uids.next() == Some(effective) && uids.next().is_none(), "invalid filesystem UID");

    for field in ["CapInh:", "CapPrm:", "CapEff:", "CapAmb:"] {
        let value = status_field(&status, field);
        assert!(!value.is_empty() && value.bytes().all(|b| b == b'0'), "guest capability present");
    }
    assert!(status_field(&status, "NoNewPrivs:") == "1", "no_new_privs required");

    let namespace = fs::read_link("/proc/self/ns/net").expect("network namespace unavailable");
    let namespace = namespace.to_str().expect("invalid network namespace");
    assert!(
        namespace.strip_prefix("net:[").and_then(|s| s.strip_suffix(']'))
            .and_then(|s| s.parse::<u64>().ok()).is_some_and(|id| id > 0),
        "invalid network namespace"
    );
    let devices = read_proc("/proc/self/net/dev");
    let mut interfaces = devices.lines().skip(2);
    assert!(
        interfaces.next().and_then(|row| row.split_once(':')).map(|(name, _)| name.trim())
            == Some("lo") && interfaces.next().is_none(),
        "only the lo interface may exist"
    );
    // SAFETY: if_nametoindex reads the kernel interface index for a fixed C string.
    assert!(unsafe { libc::if_nametoindex(c"lo".as_ptr()) } != 0, "loopback interface missing");
    let addresses = if_addrs::get_if_addrs().expect("cannot inspect network interface addresses");
    assert!(
        !addresses.is_empty() && addresses.iter().all(|addr| addr.name == "lo" && addr.ip().is_loopback()),
        "non-loopback interface address"
    );

    let ipv4 = read_proc("/proc/self/net/route");
    let mut routes = ipv4.lines().map(str::split_whitespace);
    let mut header = routes.next().expect("missing IPv4 route header");
    assert!(header.next() == Some("Iface") && header.next() == Some("Destination"));
    assert!(routes.all(|mut row| row.next() == Some("lo")), "non-loopback IPv4 route");
    let ipv6 = read_proc("/proc/self/net/ipv6_route");
    assert!(
        ipv6.lines().all(|line| {
            let mut row = line.split_whitespace();
            row.nth(9) == Some("lo") && row.next().is_none()
        }),
        "invalid or non-loopback IPv6 route"
    );

    if matches!(carrier, Carrier::Tls443) {
        let floor = read_proc("/proc/sys/net/ipv4/ip_unprivileged_port_start");
        assert!(floor.trim().parse::<u16>().is_ok_and(|port| port <= 443), "TCP 443 unavailable");
    }
    effective
}

fn read_proc(path: &str) -> String {
    fs::read_to_string(path).expect("cannot read Linux guest state")
}

fn status_field<'a>(status: &'a str, field: &str) -> &'a str {
    status.lines().find_map(|line| line.strip_prefix(field))
        .expect("missing Linux process status field").trim()
}

pub(crate) fn observe_udp(carrier: Carrier) -> &'static str {
    let v4 = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
    let v6 = SocketAddr::from((Ipv6Addr::LOCALHOST, 0));
    match carrier {
        Carrier::Tls443 => {
            require_udp_denied(v4);
            require_udp_denied(v6);
            "blocked"
        }
        Carrier::Quic => {
            let receiver = UdpSocket::bind(v4).expect("IPv4 loopback UDP bind failed");
            receiver.set_read_timeout(Some(Duration::from_secs(1))).expect("UDP deadline failed");
            let target = receiver.local_addr().expect("UDP probe address unavailable");
            let sender = UdpSocket::bind(v4).expect("UDP probe sender bind failed");
            let source = sender.local_addr().expect("UDP probe source unavailable");
            assert!(sender.send_to(&[1], target).ok() == Some(1), "UDP probe send failed");
            let mut packet = [0; 2];
            let received = receiver.recv_from(&mut packet).expect("UDP probe receive failed");
            assert!(received == (1, source) && packet[0] == 1, "unexpected UDP probe");
            "available"
        }
    }
}

fn require_udp_denied(mut address: SocketAddr) {
    let send = UdpSocket::bind(address).and_then(|socket| {
        address.set_port(443);
        socket.send_to(&[1], address)
    });
    assert!(
        matches!(send.as_ref().err().and_then(io::Error::raw_os_error), Some(libc::EACCES | libc::EPERM)),
        "loopback UDP must fail with EACCES or EPERM"
    );
}
