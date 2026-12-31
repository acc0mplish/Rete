//! Dedicated TCP 443 listener that feeds accepted streams into the QUIC
//! abstraction socket created by [`super::pair`].
//!
//! Admission happens right after `accept`, before any handshake bytes are read:
//! every accepted connection holds one slot until its serving task exits. Slots
//! are bounded both globally and per normalized source network (IPv4 address, or
//! IPv6 /64; IPv4-mapped IPv6 is treated as IPv4).

use std::collections::HashMap;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use quinn::AsyncUdpSocket;
use tokio::net::TcpListener;

/// Upper bound on concurrently admitted TCP connections across all sources.
/// A single source configured with a larger per-IP limit is allowed up to that
/// limit instead, so the global cap never drops below the per-IP cap.
pub const MAX_CONNECTIONS: usize = 4096;

/// First delay before retrying a transient `accept` failure, and the cap that
/// bounds the exponential backoff.
const INITIAL_ACCEPT_BACKOFF: Duration = Duration::from_millis(10);
const MAX_ACCEPT_BACKOFF: Duration = Duration::from_secs(1);

/// Temporary resource-exhaustion errno values, taken from the platform's libc
/// so each target uses its own numbering (macOS ENOBUFS is 55, for example).
#[cfg(unix)]
const TEMPORARY_EXHAUSTION_CODES: &[i32] =
    &[libc::ENOMEM, libc::ENFILE, libc::EMFILE, libc::ENOBUFS];

/// Additional transient network errors Linux/Android can report from `accept`
/// while the listening socket remains usable.
#[cfg(any(target_os = "linux", target_os = "android"))]
const TRANSIENT_NETWORK_ACCEPT_CODES: &[i32] = &[
    libc::EPROTO,
    libc::ENETDOWN,
    libc::EHOSTUNREACH,
    libc::ENETUNREACH,
    libc::ENOPROTOOPT,
    libc::EHOSTDOWN,
    libc::ENONET,
    libc::EOPNOTSUPP,
];

fn is_transient_accept_errno(code: i32) -> bool {
    #[cfg(unix)]
    if TEMPORARY_EXHAUSTION_CODES.contains(&code) {
        return true;
    }
    #[cfg(any(target_os = "linux", target_os = "android"))]
    if TRANSIENT_NETWORK_ACCEPT_CODES.contains(&code) {
        return true;
    }
    let _ = code;
    false
}

/// Whether an `accept` failure leaves the listening socket usable. Interrupted,
/// reset/aborted, non-blocking, transient network, and resource-exhaustion
/// errors are transient; anything else (bad descriptor, invalid state) is fatal.
fn is_transient_accept_error(error: &io::Error) -> bool {
    match error.kind() {
        io::ErrorKind::Interrupted
        | io::ErrorKind::ConnectionAborted
        | io::ErrorKind::ConnectionReset
        | io::ErrorKind::WouldBlock
        | io::ErrorKind::OutOfMemory => true,
        _ => error.raw_os_error().is_some_and(is_transient_accept_errno),
    }
}

fn next_accept_backoff(current: Duration) -> Duration {
    current.saturating_mul(2).min(MAX_ACCEPT_BACKOFF)
}

/// Bind the dedicated TCP listener and start accepting connections for the
/// abstract QUIC socket pair. Returns the socket to hand to
/// `quinn::Endpoint::new_with_abstract_socket`.
pub async fn listen(address: SocketAddr, max_per_ip: usize) -> io::Result<Arc<dyn AsyncUdpSocket>> {
    let listener = TcpListener::bind(address).await?;
    let local = listener.local_addr()?;
    let (socket, hub) = super::pair(local);
    let socket: Arc<dyn AsyncUdpSocket> = socket;

    let limits = Arc::new(Limits::new(MAX_CONNECTIONS.max(max_per_ip), max_per_ip));
    let accept_hub = hub.clone();
    tokio::spawn(async move {
        // Guarantees that both the global count and the per-source map are
        // released even if the task exits through panic or cancellation.
        let _clear = ClearOnDrop(limits.clone());
        let closed = accept_hub.closed();
        tokio::pin!(closed);
        let mut backoff = INITIAL_ACCEPT_BACKOFF;
        loop {
            tokio::select! {
                biased;
                _ = &mut closed => break,
                accepted = listener.accept() => match accepted {
                    Ok((stream, peer)) => {
                        backoff = INITIAL_ACCEPT_BACKOFF;
                        let Some(slot) = limits.admit(peer.ip()) else {
                            // Over the global or per-IP limit: reject before
                            // reading any handshake data.
                            drop(stream);
                            continue;
                        };
                        let _ = stream.set_nodelay(true);
                        let hub = accept_hub.clone();
                        tokio::spawn(async move {
                            let _slot = slot;
                            if let Err(error) = super::io_stream::serve(stream, peer, hub).await {
                                tracing::debug!(%peer, %error, "tcp443 connection ended");
                            }
                        });
                    }
                    Err(error) if is_transient_accept_error(&error) => {
                        // Keep the shared endpoint alive: retry after a bounded
                        // delay, but wake promptly when the socket closes.
                        tracing::warn!(%error, ?backoff, "tcp443 accept failed transiently; retrying");
                        tokio::select! {
                            biased;
                            _ = &mut closed => break,
                            _ = tokio::time::sleep(backoff) => {}
                        }
                        backoff = next_accept_backoff(backoff);
                    }
                    Err(error) => {
                        // A fatal accept failure: notify the socket so QUIC
                        // does not wait forever and the server reports it.
                        tracing::warn!(%error, "tcp443 accept failed fatally");
                        accept_hub.fail();
                        break;
                    }
                },
            }
        }
    });

    Ok(socket)
}

/// Normalize a source address to the key used for the per-IP limit.
fn source_key(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V4(v4) => IpAddr::V4(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return IpAddr::V4(v4);
            }
            let mut segments = v6.segments();
            segments[4..].fill(0);
            IpAddr::V6(segments.into())
        }
    }
}

#[derive(Default)]
struct Counts {
    global: usize,
    per_ip: HashMap<IpAddr, usize>,
}

struct Limits {
    max_global: usize,
    max_per_ip: usize,
    counts: Mutex<Counts>,
}

impl Limits {
    fn new(max_global: usize, max_per_ip: usize) -> Self {
        Self {
            max_global,
            max_per_ip,
            counts: Mutex::new(Counts::default()),
        }
    }

    fn admit(self: &Arc<Self>, ip: IpAddr) -> Option<Slot> {
        let key = source_key(ip);
        let mut counts = self.counts.lock().unwrap_or_else(|e| e.into_inner());
        if counts.global >= self.max_global {
            return None;
        }
        let count = counts.per_ip.entry(key).or_insert(0);
        if *count >= self.max_per_ip {
            return None;
        }
        *count += 1;
        counts.global += 1;
        Some(Slot {
            limits: self.clone(),
            key,
        })
    }

    /// Release every slot and forget all per-source entries. Active guards that
    /// drop later become no-ops, so counters never underflow.
    fn clear(&self) {
        let mut counts = self.counts.lock().unwrap_or_else(|e| e.into_inner());
        counts.global = 0;
        counts.per_ip.clear();
    }
}

struct Slot {
    limits: Arc<Limits>,
    key: IpAddr,
}

impl Drop for Slot {
    fn drop(&mut self) {
        let mut counts = self.limits.counts.lock().unwrap_or_else(|e| e.into_inner());
        counts.global = counts.global.saturating_sub(1);
        let remove = if let Some(count) = counts.per_ip.get_mut(&self.key) {
            *count = count.saturating_sub(1);
            *count == 0
        } else {
            false
        };
        if remove {
            counts.per_ip.remove(&self.key);
        }
    }
}

struct ClearOnDrop(Arc<Limits>);

impl Drop for ClearOnDrop {
    fn drop(&mut self) {
        self.0.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn transient_accept_errors_are_classified_as_retryable() {
        for kind in [
            io::ErrorKind::Interrupted,
            io::ErrorKind::ConnectionAborted,
            io::ErrorKind::ConnectionReset,
            io::ErrorKind::WouldBlock,
            io::ErrorKind::OutOfMemory,
        ] {
            let error = io::Error::new(kind, "transient");
            assert!(is_transient_accept_error(&error), "{kind:?}");
        }
        #[cfg(unix)]
        for code in [libc::ENOMEM, libc::ENFILE, libc::EMFILE, libc::ENOBUFS] {
            let error = io::Error::from_raw_os_error(code);
            assert!(is_transient_accept_error(&error), "errno {code}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn platform_enobufs_numbering_is_transient() {
        // macOS ENOBUFS is 55, unlike the Linux value 105.
        #[cfg(target_os = "macos")]
        assert_eq!(libc::ENOBUFS, 55);
        let error = io::Error::from_raw_os_error(libc::ENOBUFS);
        assert!(is_transient_accept_error(&error), "errno {}", libc::ENOBUFS);
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    #[test]
    fn linux_network_accept_errors_are_transient() {
        for code in [
            libc::EPROTO,
            libc::ENETDOWN,
            libc::EHOSTUNREACH,
            libc::ENETUNREACH,
            libc::ENOPROTOOPT,
            libc::EHOSTDOWN,
            libc::ENONET,
            libc::EOPNOTSUPP,
        ] {
            let error = io::Error::from_raw_os_error(code);
            assert!(is_transient_accept_error(&error), "errno {code}");
        }
    }

    #[test]
    fn fatal_accept_errors_are_not_retried() {
        for error in [
            io::Error::new(io::ErrorKind::PermissionDenied, "fatal"),
            io::Error::new(io::ErrorKind::InvalidInput, "fatal"),
            io::Error::new(io::ErrorKind::Other, "fatal"),
            io::Error::from_raw_os_error(9),
        ] {
            assert!(!is_transient_accept_error(&error), "{error}");
        }
        #[cfg(unix)]
        for code in [libc::EBADF, libc::EINVAL] {
            let error = io::Error::from_raw_os_error(code);
            assert!(!is_transient_accept_error(&error), "errno {code}");
        }
    }

    #[test]
    fn accept_backoff_grows_but_is_bounded() {
        let first = next_accept_backoff(INITIAL_ACCEPT_BACKOFF);
        assert_eq!(first, Duration::from_millis(20));
        let mut delay = first;
        for _ in 0..32 {
            delay = next_accept_backoff(delay);
            assert!(delay <= MAX_ACCEPT_BACKOFF);
        }
        assert_eq!(delay, MAX_ACCEPT_BACKOFF);
    }

    #[test]
    fn sources_are_normalized_per_ip_and_ipv6_64() {
        assert_eq!(source_key(ip("192.0.2.1")), ip("192.0.2.1"));
        assert_eq!(source_key(ip("::ffff:192.0.2.1")), ip("192.0.2.1"));
        let a = source_key(ip("2001:db8:1:2:3:4:5:6"));
        let b = source_key(ip("2001:db8:1:2:ffff::1"));
        let c = source_key(ip("2001:db8:1:3::1"));
        assert_eq!(a, b);
        assert_ne!(a, c);
    }

    #[test]
    fn slots_enforce_per_ip_and_global_limits_and_release() {
        let limits = Arc::new(Limits::new(3, 2));
        let a = ip("192.0.2.1");
        let b = ip("192.0.2.2");
        let c = ip("192.0.2.3");
        let one = limits.admit(a).unwrap();
        let two = limits.admit(a).unwrap();
        assert!(
            limits.admit(a).is_none(),
            "second slot for a fills its limit"
        );
        let three = limits.admit(b).unwrap();
        assert!(limits.admit(c).is_none(), "global limit reached");

        drop(two);
        let fourth = limits.admit(c).expect("released slot is reusable");
        drop((one, three, fourth));
        let counts = limits.counts.lock().unwrap();
        assert_eq!(counts.global, 0);
        assert!(counts.per_ip.is_empty());
    }

    #[test]
    fn mapped_ipv4_shares_limit_and_clear_is_safe_with_live_slots() {
        let limits = Arc::new(Limits::new(4, 2));
        let v4 = limits.admit(ip("192.0.2.1")).unwrap();
        let mapped = limits.admit(ip("::ffff:192.0.2.1")).unwrap();
        assert!(limits.admit(ip("192.0.2.1")).is_none());
        limits.clear();
        {
            let counts = limits.counts.lock().unwrap();
            assert_eq!(counts.global, 0);
            assert!(counts.per_ip.is_empty());
        }
        drop((v4, mapped));
        let counts = limits.counts.lock().unwrap();
        assert_eq!(counts.global, 0);
        assert!(counts.per_ip.is_empty());
    }
}
