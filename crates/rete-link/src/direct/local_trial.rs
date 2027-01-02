//! `test-hooks` only: loopback constraints for isolated single-process offline benchmarks (not a production feature).
//!
//! [`install`] accepts only a relay address on `127.0.0.1` with a non-zero port, and each process permits installation only once.
//! After installation (before sealing):
//! * [`super::socket::bind`] requires the installed relay address to be passed, binds `127.0.0.1:0` instead, and registers the endpoint port;
//! * [`super::candidates`] skips route/interface probing and returns only its own registered, verified loopback endpoints;
//! * Punching sockets send only to the installed relay or currently alive local endpoints, and accept datagrams only from them.
//!
//! [`Guard`] provides the alive endpoint count and rejection count; after Drop it permanently seals this process and accepts no new bindings.
//! No addresses or keys are exposed externally.

use std::collections::HashMap;
use std::io::{self, IoSliceMut};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};

use quinn::udp::RecvMeta;

/// Count of send/receive datagrams rejected by the constraints.
static REJECTED: AtomicU64 = AtomicU64::new(0);
/// The sole trial state within the process. It stays in `Some` until process exit; after Drop, `sealed` remains permanently true.
static STATE: Mutex<Option<State>> = Mutex::new(None);

struct State {
    relay: SocketAddr,
    /// Alive local endpoint port -> unique ownership ID.
    owned: HashMap<u16, u64>,
    next_id: u64,
    sealed: bool,
}

fn lock() -> MutexGuard<'static, Option<State>> {
    STATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn is_loopback_v4(addr: SocketAddr) -> bool {
    addr.ip() == IpAddr::V4(Ipv4Addr::LOCALHOST)
}

/// Guard for an installed local trial. Drop permanently seals this process against further connections.
#[derive(Debug)]
pub struct Guard {
    _private: (),
}

impl Guard {
    /// Number of currently alive registered endpoints.
    pub fn peer_count(&self) -> usize {
        lock().as_ref().map_or(0, |state| state.owned.len())
    }

    /// Number of send/receive datagrams rejected by the constraints.
    pub fn rejected(&self) -> u64 {
        REJECTED.load(Ordering::SeqCst)
    }

    /// Permanently seals this process and returns the total number of rejected datagrams, both in one critical section under the state lock.
    /// Because every rejection count is updated while holding that lock, once this returns no rejection decided before sealing can still be pending.
    /// The lock is released before `self` is dropped so the drop remains idempotent and cannot deadlock on re-entry.
    pub fn seal_and_report(self) -> u64 {
        let rejected = {
            let mut slot = lock();
            if let Some(state) = slot.as_mut() {
                state.sealed = true;
            }
            REJECTED.load(Ordering::SeqCst)
        };
        drop(self);
        rejected
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        // `STATE` always remains in `Some`, and once `sealed` is set it never resets; subsequent `install` calls also fail because the slot is occupied.
        if let Some(state) = lock().as_mut() {
            state.sealed = true;
        }
    }
}

/// Installs the local trial: `relay` must be a concrete `127.0.0.1` address with a non-zero port; installation is allowed only once per process
/// (installing again after the guard is dropped also fails).
pub fn install(relay: SocketAddr) -> io::Result<Guard> {
    if !is_loopback_v4(relay) || relay.port() == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "local trial relay must be 127.0.0.1 with a non-zero port",
        ));
    }
    let mut slot = lock();
    if slot.is_some() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "local trial is already installed or sealed in this process",
        ));
    }
    REJECTED.store(0, Ordering::SeqCst);
    *slot = Some(State {
        relay,
        owned: HashMap::new(),
        next_id: 1,
        sealed: false,
    });
    Ok(Guard { _private: () })
}

/// Whether a local trial has been installed (stays true after sealing, keeping candidate discovery always short-circuited with no external probes).
pub(super) fn installed() -> bool {
    lock().is_some()
}

/// Strictly parses numeric IPv4 `ip:port` (no hostnames, brackets, IPv6, or port 0).
fn parse_exact_numeric_ipv4(server: &str) -> Option<SocketAddr> {
    let (host, port) = server.rsplit_once(':')?;
    if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let ip = host.parse::<Ipv4Addr>().ok()?;
    let port = port.parse::<u16>().ok()?;
    (port != 0).then_some(SocketAddr::new(IpAddr::V4(ip), port))
}

/// Validation before connecting (`net.rs` calls this before resolving the address or connecting):
/// * returns `Ok(None)` when no trial is installed (preserving existing behavior);
/// * when installed (including after sealing), requires `udp` to be true and `server` to be an exact numeric IPv4 `ip:port`
///   equal to the installed `127.0.0.1` relay address; once sealed, always reject.
/// When valid, returns `Ok(Some(relay))`, so the caller needs no further name resolution.
pub(crate) fn validate_connect(
    server: &str,
    udp: bool,
) -> io::Result<Option<SocketAddr>> {
    let slot = lock();
    let Some(state) = slot.as_ref() else {
        return Ok(None);
    };
    if state.sealed {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "local trial is sealed",
        ));
    }
    if !udp {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "local trial requires a UDP relay transport",
        ));
    }
    let Some(addr) = parse_exact_numeric_ipv4(server) else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "local trial relay must be a numeric IPv4 address and port",
        ));
    };
    if addr != state.relay {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "local trial relay does not match the installed relay",
        ));
    }
    Ok(Some(state.relay))
}

/// Reused by UDP-only paths: rejects non-UDP transport when a trial is installed (including after sealing).
pub(crate) fn require_udp(udp: bool) -> io::Result<()> {
    let slot = lock();
    let Some(state) = slot.as_ref() else {
        return Ok(());
    };
    if state.sealed {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "local trial is sealed",
        ));
    }
    if !udp {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "local trial requires a UDP relay transport",
        ));
    }
    Ok(())
}

/// Pre-bind credential: confirms the trial is installed, not sealed, and `peer` is exactly the installed relay address.
pub(super) struct Binding {
    relay: SocketAddr,
}

/// Called by `socket::bind` before binding. Returns `Ok(None)` when no trial is installed (preserving existing behavior).
pub(super) fn begin_bind(peer: SocketAddr) -> io::Result<Option<Binding>> {
    let slot = lock();
    let Some(state) = slot.as_ref() else {
        return Ok(None);
    };
    if state.sealed {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "local trial is sealed",
        ));
    }
    if super::canonical(peer) != state.relay {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "local trial bind requires the installed relay",
        ));
    }
    Ok(Some(Binding {
        relay: state.relay,
    }))
}

impl Binding {
    /// Registers the just-bound endpoint: must be concrete `127.0.0.1` with a non-zero port. The returned ownership handle releases the port on Drop.
    pub(super) fn claim(self, local: SocketAddr) -> io::Result<Owned> {
        if !is_loopback_v4(local) || local.port() == 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "local trial endpoint must be a concrete loopback IPv4 address",
            ));
        }
        let mut slot = lock();
        let Some(state) = slot.as_mut() else {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "local trial is not installed",
            ));
        };
        if state.sealed {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "local trial is sealed",
            ));
        }
        if state.relay != self.relay {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "local trial changed",
            ));
        }
        if state.owned.contains_key(&local.port()) {
            return Err(io::Error::new(
                io::ErrorKind::AddrInUse,
                "local trial endpoint is already owned",
            ));
        }
        let id = state.next_id;
        state.next_id = state.next_id.wrapping_add(1);
        state.owned.insert(local.port(), id);
        Ok(Owned {
            port: local.port(),
            id,
        })
    }
}

/// Ownership handle for a single endpoint port. Released when the last socket reference is dropped, so the old endpoint's port is not kept allowed.
#[derive(Debug)]
pub(super) struct Owned {
    port: u16,
    id: u64,
}

impl Owned {
    pub(super) fn port(&self) -> u16 {
        self.port
    }
}

impl Drop for Owned {
    fn drop(&mut self) {
        let mut slot = lock();
        if let Some(state) = slot.as_mut() {
            // Release only the registration still matching this ownership, to avoid deleting a port that a new endpoint has reused.
            if state.owned.get(&self.port) == Some(&self.id) {
                state.owned.remove(&self.port);
            }
        }
    }
}

/// Returns this socket's own loopback address as the sole candidate if it is still an alive registered endpoint.
pub(super) fn owned_candidate(local: SocketAddr, owned: Option<&Owned>) -> Option<SocketAddr> {
    let owned = owned?;
    if owned.port() != local.port() || !is_loopback_v4(local) || local.port() == 0 {
        return None;
    }
    let slot = lock();
    let state = slot.as_ref()?;
    if state.sealed {
        return None;
    }
    (state.owned.get(&local.port()) == Some(&owned.id)).then_some(local)
}

/// Whether the destination is allowed: the installed relay address or a currently alive local endpoint address.
fn destination_allowed(state: &State, addr: SocketAddr) -> bool {
    let addr = super::canonical(addr);
    if addr == state.relay {
        return true;
    }
    is_loopback_v4(addr) && state.owned.contains_key(&addr.port())
}

/// `PunchSocket::try_send` constraint: allowed when no trial is installed; once installed, sends are allowed only to the relay or alive endpoints.
/// Destination validation and the actual send complete synchronously under the same state lock (`send` must be synchronous, bounded, and not re-enter the state lock),
/// so Guard or endpoint ownership Drop must wait for send to return before sealing/unregistering, avoiding a gap between validation and sending.
pub(super) fn guarded_send<T>(
    destination: SocketAddr,
    send: impl FnOnce() -> io::Result<T>,
) -> io::Result<T> {
    let slot = lock();
    if slot.is_none() {
        // Trial not installed: do not hold the state lock; preserve existing behavior.
        drop(slot);
        return send();
    }
    let state = slot.as_ref().expect("local trial state checked above");
    if state.sealed || !destination_allowed(state, destination) {
        // Count the rejection before releasing the lock so sealing under the same lock observes every pre-seal rejection.
        REJECTED.fetch_add(1, Ordering::SeqCst);
        drop(slot);
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "local trial rejected destination",
        ));
    }
    // Hold the lock until the inner try_send returns; Drop needs the same lock to seal or unregister the port.
    send()
}

/// `poll_recv` constraint: returns unchanged when no trial is installed; once installed, drops datagrams whose source is not the relay or an alive endpoint,
/// compacts retained entries in place, and returns the retained count.
pub(super) fn filter_recv(bufs: &mut [IoSliceMut<'_>], meta: &mut [RecvMeta], n: usize) -> usize {
    let slot = lock();
    let Some(state) = slot.as_ref() else {
        return n;
    };
    let limit = n.min(bufs.len()).min(meta.len());
    let mut kept = 0usize;
    let mut dropped = 0u64;
    for i in 0..limit {
        let allowed = !state.sealed && destination_allowed(state, meta[i].addr);
        if allowed {
            if kept != i {
                bufs.swap(kept, i);
                meta.swap(kept, i);
            }
            kept += 1;
        } else {
            dropped += 1;
        }
    }
    // Count dropped datagrams before releasing the lock so sealing under the same lock observes every pre-seal rejection.
    if dropped > 0 {
        REJECTED.fetch_add(dropped, Ordering::SeqCst);
    }
    drop(slot);
    kept
}

#[cfg(test)]
mod tests {
    use super::*;

    // Exact ignored test: installs the process-wide trial, so it must run alone in its own process (`--ignored <name>`).
    #[test]
    #[ignore = "installs the process-wide local trial; run alone with --ignored"]
    fn local_trial_seal_and_report_isolated() {
        let relay = SocketAddr::from((Ipv4Addr::LOCALHOST, 40_000));
        let guard = install(relay).expect("trial installs");
        let stray = SocketAddr::from((Ipv4Addr::LOCALHOST, 40_001));
        let err = guarded_send(stray, || Ok(())).expect_err("stray destination must be rejected");
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(guard.rejected(), 1);
        // Sealing and reporting happen in one lock section and Drop afterwards must not deadlock.
        assert_eq!(guard.seal_and_report(), 1);
        // The process-wide slot stays occupied and sealed, and later rejections are counted after the sealed report.
        let err = guarded_send(stray, || Ok(())).expect_err("sealed trial rejects sends");
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(REJECTED.load(Ordering::SeqCst), 2);
        let err = install(relay).expect_err("sealed trial cannot be reinstalled");
        assert_eq!(err.kind(), io::ErrorKind::AlreadyExists);
    }
}
