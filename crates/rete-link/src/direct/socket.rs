//! 连中转用的 UDP socket：quinn 照常用它收发；打洞也用**同一个** socket。即使本地端口不变，
//! NAT 分给直连的公网端口也可能不同于中转看到的端口。两端在这里认出本轮的打洞包，学习实际来源。
//!
//! socket 是双栈的（IPv6，同时收发 IPv4）：中转走哪种地址都行，直连也能两种地址都试（见 [`super::candidates`]）。
//! 系统不让开双栈的（关掉了 IPv6）退回按中转的地址族开。收发缓冲区调大了（见 [`crate::udp`]）。

use std::collections::HashMap;
use std::io::{self, IoSliceMut};
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock};
use std::task::{Context, Poll, ready};
use std::time::Duration;

use quinn::udp::{RecvMeta, Transmit};
use quinn::{AsyncUdpSocket, Runtime, UdpPoller};
use tokio::sync::mpsc;

/// 不是 QUIC 包。带随机标记也只有 20 字节，短于 QUIC 无状态重置的最小长度。
const PUNCH: [u8; 4] = [0, b'a', b'h', b'p'];
type Token = [u8; 16];
const TAGGED_LEN: usize = PUNCH.len() + size_of::<Token>();
/// 每轮至多额外尝试两个实际收到打洞包的端口，不猜端口。
const MAX_LEARNED: usize = 2;

/// 标记经加密控制通道交给对方，但会明文出现在 UDP 包里。只接受对方已公告的 IP，
/// 不让重放把 QUIC 握手引向任意地址；连接仍须通过证书指纹校验。
#[derive(Debug)]
struct Listener {
    known: Vec<SocketAddr>,
    heard: bool,
    remaining: usize,
    tx: mpsc::Sender<SocketAddr>,
}

impl Listener {
    fn observe(&mut self, from: SocketAddr) {
        let from = super::canonical(from);
        if from.port() == 0 || !self.known.iter().any(|a| a.ip() == from.ip()) {
            return;
        }
        // 即使端口没变，也是区分“没收到打洞包”和“QUIC 握手失败”的证据。
        self.heard = true;
        if self.remaining == 0 || self.known.contains(&from) {
            return;
        }
        self.known.push(from);
        self.remaining -= 1;
        let _ = self.tx.try_send(from);
    }
}

/// 每个会话每轮一个。选中连接、超时、新一轮或会话取消时立即注销。
pub(super) struct Listening<'a> {
    socket: &'a PunchSocket,
    pub token: Token,
    pub learned: mpsc::Receiver<SocketAddr>,
}

impl Listening<'_> {
    pub fn heard(&self) -> bool {
        self.socket.listeners.lock().unwrap()[&self.token].heard
    }
}

impl Drop for Listening<'_> {
    fn drop(&mut self) {
        self.socket.listeners.lock().unwrap().remove(&self.token);
    }
}

/// 包了一层的 socket：除了打洞，什么都原样交给 quinn 自己的实现
#[derive(Debug)]
struct PunchSocket {
    /// Test-only: ownership of the local endpoint registered for the loopback trial; explicitly unregistered in `Drop` before `inner`.
    #[cfg(feature = "test-hooks")]
    owned: Option<super::local_trial::Owned>,
    inner: Arc<dyn AsyncUdpSocket>,
    listeners: Mutex<HashMap<Token, Listener>>,
    observer: OnceLock<crate::net::Observer>,
    /// 测试用：只往这个地址发，发给别处的悄悄丢掉（模拟直连断了）
    #[cfg(feature = "test-hooks")]
    only_to: Mutex<Option<SocketAddr>>,
}

#[cfg(feature = "test-hooks")]
impl Drop for PunchSocket {
    fn drop(&mut self) {
        // Explicitly unregister the local endpoint first, then drop the underlying socket field.
        drop(self.owned.take());
    }
}

impl PunchSocket {
    fn inspect(&self, buf: &[u8], meta: &RecvMeta) {
        // 通常只有一个数据报。GRO 可能把同一来源的多个包合在一起，最后一个还可能短一些。
        if meta.len != TAGGED_LEN && meta.len <= meta.stride {
            return;
        }
        for packet in buf[..meta.len].chunks(meta.stride.max(1)) {
            if packet.len() == TAGGED_LEN && packet.starts_with(&PUNCH) {
                let token = &packet[PUNCH.len()..];
                if let Some(l) = self.listeners.lock().unwrap().get_mut(token) {
                    l.observe(meta.addr);
                }
            }
        }
    }
}

impl AsyncUdpSocket for PunchSocket {
    fn create_io_poller(self: Arc<Self>) -> Pin<Box<dyn UdpPoller>> {
        self.inner.clone().create_io_poller()
    }

    fn try_send(&self, transmit: &Transmit) -> io::Result<()> {
        #[cfg(feature = "test-hooks")]
        {
            // Perform the allow check and inner try_send synchronously under the local trial state lock, preventing guard/endpoint release after the check.
            super::local_trial::guarded_send(transmit.destination, || {
                if self
                    .only_to
                    .lock()
                    .unwrap()
                    .is_some_and(|a| super::canonical(a) != super::canonical(transmit.destination))
                {
                    return Ok(());
                }
                self.inner.try_send(transmit)
            })
        }
        #[cfg(not(feature = "test-hooks"))]
        {
            self.inner.try_send(transmit)
        }
    }

    fn poll_recv(
        &self,
        cx: &mut Context,
        bufs: &mut [IoSliceMut<'_>],
        meta: &mut [RecvMeta],
    ) -> Poll<io::Result<usize>> {
        loop {
            let n = ready!(self.inner.poll_recv(cx, bufs, meta))?;
            #[cfg(feature = "test-hooks")]
            let n = {
                let kept = super::local_trial::filter_recv(bufs, meta, n);
                if kept == 0 && n != 0 {
                    continue;
                }
                kept
            };
            for (buf, m) in bufs.iter().zip(meta.iter()).take(n) {
                self.inspect(buf, m);
            }
            // No separate read task and no changes to quinn's batches, segmentation, or other packets; quinn drops these short packets.
            return Poll::Ready(Ok(n));
        }
    }

    fn local_addr(&self) -> io::Result<SocketAddr> {
        self.inner.local_addr()
    }

    fn max_transmit_segments(&self) -> usize {
        self.inner.max_transmit_segments()
    }

    fn max_receive_segments(&self) -> usize {
        self.inner.max_receive_segments()
    }

    fn may_fragment(&self) -> bool {
        self.inner.may_fragment()
    }
}

/// Send hole-punch packets from the socket connected to the relay. When `relay_only` is explicitly true (relay-only transports such as TCP 443 relay):
/// no candidate discovery, no address observation, no hole punching, and no extra UDP or peer traffic.
#[derive(Clone, Debug)]
pub struct Punch {
    socket: Arc<PunchSocket>,
    relay_only: bool,
}

impl Punch {
    /// Whether provided by a relay-only transport (see [`relay_only`]).
    pub fn is_relay_only(&self) -> bool {
        self.relay_only
    }

    pub(crate) fn set_observer(&self, observer: crate::net::Observer) {
        if !self.relay_only {
            let _ = self.socket.observer.set(observer);
        }
    }

    pub(super) async fn mapped(&self, endpoint: &quinn::Endpoint) -> Option<SocketAddr> {
        if self.relay_only {
            return None;
        }
        self.socket.observer.get()?.mapped(endpoint).await
    }

    /// 先登记再回答候选，以免错过比握手更早到达的打洞包。
    pub(super) fn listen(&self, addrs: &[SocketAddr]) -> Listening<'_> {
        self.listen_with(rand::random(), addrs)
    }

    /// 被控端先把随机标记放进提议。收到加密回答后才知道哪些来源 IP 可以接受。
    pub(super) fn listen_with(&self, token: Token, addrs: &[SocketAddr]) -> Listening<'_> {
        let (tx, learned) = mpsc::channel(MAX_LEARNED);
        self.socket.listeners.lock().unwrap().insert(
            token,
            Listener {
                known: addrs.to_vec(),
                heard: false,
                remaining: MAX_LEARNED,
                tx,
            },
        );
        Listening {
            socket: &self.socket,
            token,
            learned,
        }
    }

    pub(super) fn shots(&self, addrs: &[SocketAddr], token: Option<Token>) -> Shots<'_> {
        let mut tick = tokio::time::interval(Duration::from_millis(100));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        Shots {
            socket: self,
            addrs: addrs.to_vec(),
            token,
            tick,
            left: 30,
        }
    }

    /// 往 `to` 发一个打洞包（打开本端 NAT 上通往它的映射）。发不出去就算了：过一会儿还会再发
    pub(super) fn send(&self, to: SocketAddr, token: Option<Token>) {
        // Relay-only transport has no hole-punching step: not a single packet is sent.
        if self.relay_only {
            return;
        }
        // 双栈的 socket 只认 IPv6 的地址（IPv4 写成映射地址），quinn 自己发的包也是这样
        let to = match (to, self.socket.local_addr()) {
            (SocketAddr::V4(v4), Ok(SocketAddr::V6(_))) => {
                SocketAddr::new(v4.ip().to_ipv6_mapped().into(), v4.port())
            }
            _ => to,
        };
        let mut tagged = [0; TAGGED_LEN];
        let contents = if let Some(token) = token {
            tagged[..PUNCH.len()].copy_from_slice(&PUNCH);
            tagged[PUNCH.len()..].copy_from_slice(&token);
            &tagged[..]
        } else {
            &PUNCH[..]
        };
        let _ = self.socket.try_send(&Transmit {
            destination: to,
            ecn: None,
            contents,
            segment_size: None,
            src_ip: None,
        });
    }

    /// 测试用：这个 socket 只往 `addr` 发包（`None`：恢复正常），发给别处的悄悄丢掉。
    /// 让被控端只能和中转说话，就模拟出直连突然断了
    #[cfg(feature = "test-hooks")]
    pub fn only_to(&self, addr: Option<SocketAddr>) {
        *self.socket.only_to.lock().unwrap() = addr;
    }

    /// For the loopback trial: this socket's own loopback address (only while it is still a live registered endpoint).
    #[cfg(feature = "test-hooks")]
    pub(super) fn trial_candidate(&self) -> Option<SocketAddr> {
        let local = self.socket.local_addr().ok()?;
        super::local_trial::owned_candidate(local, self.socket.owned.as_ref())
    }
}

/// 两端各发 30 轮；发现新端口立即向它回打，控制端还会向它发起带指纹校验的 QUIC。
/// 到时只停止定时发包，仍可学习端口。外层会话统一限制这轮的总时长。
pub(super) struct Shots<'a> {
    socket: &'a Punch,
    addrs: Vec<SocketAddr>,
    token: Option<Token>,
    tick: tokio::time::Interval,
    left: u8,
}

impl Shots<'_> {
    pub async fn next(&mut self, learned: &mut mpsc::Receiver<SocketAddr>) -> SocketAddr {
        loop {
            tokio::select! {
                _ = self.tick.tick(), if self.left > 0 => {
                    self.left -= 1;
                    for &addr in &self.addrs {
                        self.socket.send(addr, self.token);
                    }
                }
                Some(addr) = learned.recv() => {
                    self.socket.send(addr, self.token);
                    self.addrs.push(addr);
                    return addr;
                }
                else => std::future::pending().await,
            }
        }
    }
}

/// [`bind`] 的结果：交给 quinn 的 socket、打洞用的句柄、quinn 的运行时
pub(crate) type Bound = (Arc<dyn AsyncUdpSocket>, Punch, Arc<dyn Runtime>);

/// Default bind: dual-stack; if dual-stack is unavailable, bind by `peer`'s (the server to connect to) address family
fn bind_wildcard(peer: SocketAddr) -> io::Result<std::net::UdpSocket> {
    crate::udp::bind((Ipv6Addr::UNSPECIFIED, 0).into(), true).or_else(|_| {
        let any: SocketAddr = if peer.is_ipv6() {
            (Ipv6Addr::UNSPECIFIED, 0).into()
        } else {
            (Ipv4Addr::UNSPECIFIED, 0).into()
        };
        crate::udp::bind(any, false)
    })
}

/// Bind a UDP socket for quinn that can also hole-punch: dual-stack; if dual-stack is unavailable, bind by `peer`'s (the server to connect to) address family.
/// When `local_trial` is enabled, bind only `127.0.0.1:0` and register the local endpoint port (see [`super::local_trial`]).
pub(crate) fn bind(peer: SocketAddr) -> io::Result<Bound> {
    let runtime =
        quinn::default_runtime().ok_or_else(|| io::Error::other("no async runtime found"))?;
    #[cfg(feature = "test-hooks")]
    let trial = super::local_trial::begin_bind(peer)?;
    #[cfg(feature = "test-hooks")]
    let raw = if trial.is_some() {
        crate::udp::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)), false)?
    } else {
        bind_wildcard(peer)?
    };
    #[cfg(not(feature = "test-hooks"))]
    let raw = bind_wildcard(peer)?;
    let wrapped = runtime.wrap_udp_socket(raw)?;
    #[cfg(feature = "test-hooks")]
    let owned = match trial {
        Some(trial) => Some(trial.claim(wrapped.local_addr()?)?),
        None => None,
    };
    #[cfg(feature = "test-hooks")]
    let registered = owned.is_some();
    let socket = Arc::new(PunchSocket {
        inner: wrapped,
        listeners: Mutex::default(),
        observer: OnceLock::new(),
        #[cfg(feature = "test-hooks")]
        only_to: Default::default(),
        #[cfg(feature = "test-hooks")]
        owned,
    });
    // Test-only: only when endpoint ownership is registered and local_delay is configured, wrap an outer receive-scheduling layer around the current PunchSocket.
    #[cfg(feature = "test-hooks")]
    let outer: Arc<dyn AsyncUdpSocket> = if registered {
        super::local_delay::wrap_client(socket.clone())
    } else {
        socket.clone()
    };
    #[cfg(not(feature = "test-hooks"))]
    let outer: Arc<dyn AsyncUdpSocket> = socket.clone();
    Ok((
        outer,
        Punch {
            socket,
            relay_only: false,
        },
        runtime,
    ))
}

/// Build the same triplet as [`bind`] from an existing quinn socket (e.g. provided by the TCP 443 relay transport):
/// **no UDP bind**. The returned [`Punch`] carries the relay-only flag ([`Punch::is_relay_only`]): on both controller and controlled sides,
/// direct negotiation skips candidate discovery, address observation, direct paths and hole punching, keeping only the relay's own service.
pub(crate) fn relay_only(socket: Arc<dyn AsyncUdpSocket>) -> io::Result<Bound> {
    // Local loopback trial allows only UDP relay; relay-only transports such as TCP 443 are always rejected (even after sealing).
    #[cfg(feature = "test-hooks")]
    super::local_trial::require_udp(false)?;
    let runtime =
        quinn::default_runtime().ok_or_else(|| io::Error::other("no async runtime found"))?;
    let socket = Arc::new(PunchSocket {
        inner: socket,
        listeners: Mutex::default(),
        observer: OnceLock::new(),
        #[cfg(feature = "test-hooks")]
        only_to: Default::default(),
        #[cfg(feature = "test-hooks")]
        owned: None,
    });
    Ok((
        socket.clone(),
        Punch {
            socket,
            relay_only: true,
        },
        runtime,
    ))
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// The real loopback UDP socket recorded from each `try_send`: used to confirm no hole-punch packet is sent in relay-only mode.
    #[derive(Debug)]
    struct Counting {
        inner: Arc<dyn AsyncUdpSocket>,
        sends: Arc<AtomicUsize>,
    }

    impl AsyncUdpSocket for Counting {
        fn create_io_poller(self: Arc<Self>) -> Pin<Box<dyn UdpPoller>> {
            self.inner.clone().create_io_poller()
        }

        fn try_send(&self, transmit: &Transmit) -> io::Result<()> {
            self.sends.fetch_add(1, Ordering::SeqCst);
            self.inner.try_send(transmit)
        }

        fn poll_recv(
            &self,
            cx: &mut Context,
            bufs: &mut [IoSliceMut<'_>],
            meta: &mut [RecvMeta],
        ) -> Poll<io::Result<usize>> {
            self.inner.poll_recv(cx, bufs, meta)
        }

        fn local_addr(&self) -> io::Result<SocketAddr> {
            self.inner.local_addr()
        }

        fn max_transmit_segments(&self) -> usize {
            self.inner.max_transmit_segments()
        }

        fn max_receive_segments(&self) -> usize {
            self.inner.max_receive_segments()
        }

        fn may_fragment(&self) -> bool {
            self.inner.may_fragment()
        }
    }

    /// (relay-only triplet, send counter, local address of the supplied socket)
    pub(crate) fn relay_only_bound() -> (Bound, Arc<AtomicUsize>, SocketAddr) {
        let runtime = quinn::default_runtime().unwrap();
        let raw = crate::udp::bind(SocketAddr::from(([127, 0, 0, 1], 0)), false).unwrap();
        let supplied = raw.local_addr().unwrap();
        let inner = runtime.wrap_udp_socket(raw).unwrap();
        let sends = Arc::new(AtomicUsize::new(0));
        let socket = Arc::new(Counting {
            inner,
            sends: sends.clone(),
        });
        let bound = relay_only(socket).unwrap();
        (bound, sends, supplied)
    }

    pub(crate) fn sends(counter: &AtomicUsize) -> usize {
        counter.load(Ordering::SeqCst)
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::sends;
    use super::*;

    #[tokio::test]
    async fn relay_only_uses_the_supplied_socket_without_binding_or_punching() {
        let ((socket, punch, _runtime), counter, supplied) = test_support::relay_only_bound();
        assert!(punch.is_relay_only());
        // Returns the supplied socket's address; no extra UDP bind.
        assert_eq!(socket.local_addr().unwrap(), supplied);
        punch.send("127.0.0.1:9".parse().unwrap(), None);
        punch.send(supplied, Some([7; 16]));
        assert_eq!(sends(&counter), 0, "relay-only punch must not send any packet");

        let (_, normal, _) = bind("127.0.0.1:0".parse().unwrap()).unwrap();
        assert!(!normal.is_relay_only());
        assert_ne!(normal.socket.local_addr().unwrap().port(), 0);
    }

    #[tokio::test]
    async fn relay_only_socket_still_carries_quinn_traffic() {
        use crate::direct::tls;
        let ((socket, _punch, runtime), counter, _) = test_support::relay_only_bound();
        let endpoint = quinn::Endpoint::new_with_abstract_socket(
            quinn::EndpointConfig::default(),
            None,
            socket,
            runtime,
        )
        .unwrap();
        let server_cert = tls::Cert::generate().unwrap();
        let server = quinn::Endpoint::server(
            tls::server_config(&server_cert).unwrap(),
            "127.0.0.1:0".parse().unwrap(),
        )
        .unwrap();
        let client_cert = tls::Cert::generate().unwrap();
        let cfg = tls::client_config(&client_cert, server_cert.fingerprint).unwrap();
        let connecting = endpoint
            .connect_with(cfg, server.local_addr().unwrap(), tls::SERVER_NAME)
            .unwrap();
        let (client, server_conn) =
            tokio::time::timeout(Duration::from_secs(5), async {
                tokio::join!(connecting, async { server.accept().await.unwrap().await })
            })
            .await
            .expect("relay-only socket must carry the relay QUIC connection");
        let _ = (client.unwrap(), server_conn.unwrap());
        assert!(sends(&counter) > 0);
    }

    #[tokio::test]
    async fn only_this_rounds_tag_and_offered_ips_can_add_bounded_candidates() {
        let addr = |port| SocketAddr::from(([192, 0, 2, 1], port));
        let (_, punch, _) = bind(addr(5000)).unwrap();
        let expired = punch.listen(&[addr(5000)]).token;
        assert!(punch.socket.listeners.lock().unwrap().is_empty());
        let mut round = punch.listen(&[addr(5000)]);
        let other = punch.listen(&[addr(5000)]);
        let inspect = |from, buf: &[u8]| {
            punch.socket.inspect(
                buf,
                &RecvMeta {
                    addr: from,
                    len: buf.len(),
                    stride: TAGGED_LEN,
                    ..Default::default()
                },
            );
        };
        let packet = |token: Token| [&PUNCH[..], &token].concat();
        let valid = packet(round.token);
        inspect(addr(5001), &packet(expired));
        inspect(addr(5001), &packet(other.token));
        inspect(addr(5001), &PUNCH);
        inspect(addr(5001), &[0; TAGGED_LEN]);
        inspect(addr(0), &valid);
        inspect("192.0.2.2:5001".parse().unwrap(), &valid);
        assert!(!round.heard());
        inspect(addr(5000), &valid);
        assert!(round.heard());
        assert!(round.learned.is_empty());

        // 合并的 UDP 数据报要逐包检查。映射地址和 IPv4 的同一端口只算一个。
        inspect(
            "[::ffff:192.0.2.1]:5001".parse().unwrap(),
            &[packet(expired), valid.clone()].concat(),
        );
        assert_eq!(round.learned.try_recv().unwrap(), addr(5001));
        for port in 5001..5010 {
            inspect(addr(port), &valid);
        }
        assert_eq!(round.learned.try_recv().unwrap(), addr(5002));
        assert!(round.learned.is_empty());
    }
}
