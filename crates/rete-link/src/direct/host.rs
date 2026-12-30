//! 被控端的直连（见 [`super`] 的模块说明）。
//!
//! * [`DirectHub`]：被控端和服务器的一条连接上一个。在连中转的 endpoint 上接受控制端连过来的直连，按控制端证书的指纹
//!   交给那个会话（有会话在发候选地址时才接受：被控端不是一台随便能连的服务器）；
//! * [`run`]: one task per session. After the controller confirms the handshake, send one round of candidate addresses ([`HostMsg::Direct`], with our cert fingerprint), then wait for the controller's answer
//!   （带着它的指纹）、打洞、等它连过来（它可能从好几个地址都连上了：用它开了流的那一条，见 [`chosen`]）；
//!   通了之后接到会话的 [`Paths`] 上，每 [`PROBE_EVERY`] 在两条路上各探测一次（`HostDatagram::Probe`），
//!   按 [`Selector`] 换路；断了过一会儿再来一轮。

use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use anyhow::{Context, Result};
use quinn::{Connection, Endpoint, RecvStream};
use rete_proto::SessionLane;
use rete_proto::handshake::RoutePolicy;
use rete_proto::session::{DirectOffer, HostDatagram, HostMsg, PathReport, PathState};
use tokio::sync::{Notify, Semaphore, mpsc};
use tokio::task::JoinSet;
use tokio::time::Instant;
use tracing::{debug, info, warn};

use super::select::{PROBE_EVERY, Selector, Switch};
use super::tls::{self, Cert};
use super::{Punch, Via, candidates, usable};
use crate::clock::now_us;
use crate::host::{Acks, Outbox, Request};
use crate::lanes::{Feed, accept_direct, open_lane};
use crate::paths::{DatagramSender, Paths};
use crate::tasks::OwnedTask;

/// 同时最多这么多条还没交给会话的直连（握手中、等控制端的回答到）
const MAX_ARRIVING: usize = 8;
/// DirectHub QUIC 수락: 출발 IP(IPv6 /64) 단위 슬라이딩 60초 분당 20회 (P7 계수표)
const SOURCE_WINDOW: Duration = Duration::from_secs(60);
const SOURCE_PER_MINUTE: usize = 20;
/// DirectHub QUIC 수락: 출발 IP(IPv6 /64) 단위 동시 128개
const SOURCE_MAX_CONNS: usize = 128;
/// 이보다 많은 출발지가 쌓이면 오래된 항목을 정리한다
const MAX_TRACKED_SOURCES: usize = 2048;
/// 发了候选地址之后最多等控制端的回答这么久
const ANSWER_TIMEOUT: Duration = Duration::from_secs(10);
/// 收到控制端的回答之后最多等它连过来这么久；连过来的连接最多等它的回答这么久（回答和连接谁先到都可能）
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
/// 直连断了之后过这么久再来一轮
const RETRY_AFTER_LOSS: Duration = Duration::from_secs(2);
/// 打不通（例如对称 NAT）：再试几次，间隔越来越长，之后这个会话不再试
const RETRY_AFTER_FAILURE: [Duration; 2] = [Duration::from_secs(10), Duration::from_secs(30)];

#[derive(Default)]
struct HubState {
    /// 正在发候选地址的会话有几个：只有这时才接受直连
    offering: usize,
    /// 控制端的证书指纹 → 等它连过来的会话
    expecting: HashMap<[u8; 32], mpsc::Sender<Connection>>,
}

/// DirectHub QUIC 수락 시 출발 IP(IPv6 /64)별 제한 상태 (P7 계수표)
#[derive(Default)]
struct SourceLimits {
    /// 최근 60초의 수락 시도 (거부된 시도도 포함)
    recent: HashMap<IpAddr, VecDeque<Instant>>,
    /// 지금 살아 있는 이 출발지의 DirectHub 연결 수
    conns: HashMap<IpAddr, usize>,
}

impl SourceLimits {
    /// 수락 시도 하나를 계수하고 허용 여부를 반환한다. 이미 상한이면 거부하되 시도는 계수한다.
    fn attempt(&mut self, key: IpAddr, now: Instant) -> bool {
        let hits = self.recent.entry(key).or_default();
        while hits
            .front()
            .is_some_and(|t| now.duration_since(*t) >= SOURCE_WINDOW)
        {
            hits.pop_front();
        }
        hits.push_back(now);
        let allowed = hits.len() <= SOURCE_PER_MINUTE
            && self.conns.get(&key).copied().unwrap_or(0) < SOURCE_MAX_CONNS;
        if self.recent.len() + self.conns.len() > MAX_TRACKED_SOURCES {
            self.recent.retain(|_, v| {
                while v
                    .front()
                    .is_some_and(|t| now.duration_since(*t) >= SOURCE_WINDOW)
                {
                    v.pop_front();
                }
                !v.is_empty()
            });
            self.conns.retain(|_, n| *n > 0);
        }
        allowed
    }
}

/// 출발 IP(IPv4 또는 IPv6 /64)
fn source_key(addr: SocketAddr) -> IpAddr {
    match addr.ip().to_canonical() {
        IpAddr::V4(v4) => IpAddr::V4(v4),
        IpAddr::V6(v6) => {
            let mut seg = v6.segments();
            seg[4..].fill(0);
            IpAddr::V6(seg.into())
        }
    }
}

/// DirectHub가 받아들인 연결 하나의 출발지 동시 수. 연결이 닫히거나 수락이 실패하면 돌려준다.
struct SourceConn {
    hub: Arc<DirectHub>,
    key: IpAddr,
}

impl Drop for SourceConn {
    fn drop(&mut self) {
        let mut sources = self.hub.sources.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(n) = sources.conns.get_mut(&self.key) {
            *n -= 1;
            if *n == 0 {
                sources.conns.remove(&self.key);
            }
        }
    }
}

/// 被控端和服务器的一条连接上的直连（见模块说明）
pub struct DirectHub {
    endpoint: Endpoint,
    punch: Punch,
    relay: Connection,
    cert: Cert,
    state: Mutex<HubState>,
    /// P7 DirectHub QUIC 수락 출발지 제한
    sources: Mutex<SourceLimits>,
    /// 有会话开始等控制端了
    expected: Notify,
}

/// 交给每个会话的直连（[`crate::host::Incoming::direct`]）
#[derive(Clone)]
pub struct HostLink {
    pub hub: Arc<DirectHub>,
    /// 服务器看到的本机地址（`ServerMsg::Incoming::observed`）
    pub observed: SocketAddr,
}

/// 一个会话在发候选地址（[`DirectHub::offering`]），丢掉时不再算
struct Offering(Arc<DirectHub>);

impl Drop for Offering {
    fn drop(&mut self) {
        self.0.state.lock().unwrap().offering -= 1;
    }
}

/// 一个会话在等证书指纹是这个的控制端连过来（[`DirectHub::expect`]），丢掉时不再等
struct Expecting(Arc<DirectHub>, [u8; 32]);

impl Drop for Expecting {
    fn drop(&mut self) {
        self.0.state.lock().unwrap().expecting.remove(&self.1);
    }
}

impl DirectHub {
    /// 在被控端和服务器的连接上开始接受直连（`endpoint`、`punch`、`relay` 是 [`crate::net::Signal`] 里的）。
    /// 返回的任务丢掉时停止
    pub fn start(
        endpoint: &Endpoint,
        punch: &Punch,
        relay: &Connection,
    ) -> Result<(Arc<Self>, OwnedTask<()>)> {
        let relay_only = punch.is_relay_only();
        let cert = Cert::generate()?;
        if !relay_only {
            endpoint.set_server_config(Some(tls::server_config(&cert)?));
        }
        let hub = Arc::new(Self {
            endpoint: endpoint.clone(),
            punch: punch.clone(),
            relay: relay.clone(),
            cert,
            state: Mutex::default(),
            sources: Mutex::default(),
            expected: Notify::new(),
        });
        // Relay-only transport accepts no direct connection and waits for no peer: the task is only a placeholder and generates no traffic.
        let task = if relay_only {
            OwnedTask(tokio::spawn(std::future::pending()))
        } else {
            OwnedTask(tokio::spawn(hub.clone().accept()))
        };
        Ok((hub, task))
    }

    /// 이 출발지의 DirectHub 연결 수를 하나 올리고 가드를 돌려준다.
    fn begin_source_conn(self: &Arc<Self>, key: IpAddr) -> SourceConn {
        *self
            .sources
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .conns
            .entry(key)
            .or_default() += 1;
        SourceConn {
            hub: self.clone(),
            key,
        }
    }

    fn offering(self: &Arc<Self>) -> Offering {
        self.state.lock().unwrap().offering += 1;
        Offering(self.clone())
    }

    fn expect(self: &Arc<Self>, controller: [u8; 32]) -> (mpsc::Receiver<Connection>, Expecting) {
        let (tx, rx) = mpsc::channel(1);
        self.state.lock().unwrap().expecting.insert(controller, tx);
        self.expected.notify_waiters();
        (rx, Expecting(self.clone(), controller))
    }

    async fn accept(self: Arc<Self>) {
        let arriving = Arc::new(Semaphore::new(MAX_ARRIVING));
        while let Some(incoming) = self.endpoint.accept().await {
            // P7 DirectHub QUIC 수락: 출발 IP(IPv6 /64) 단위로 슬라이딩 60초 분당 20회와 동시 128개를
            // QUIC 수락 시점에 적용한다. 거부된 시도(offering 없음, 전역 미전달 8개 초과 포함)도 계수한다.
            // 전역 미전달 8개가 우선한다.
            let key = source_key(incoming.remote_address());
            let allowed = self
                .sources
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .attempt(key, Instant::now());
            let wanted = self.state.lock().unwrap().offering > 0;
            let permit = arriving.clone().try_acquire_owned();
            if !allowed || !wanted {
                incoming.refuse();
                continue;
            }
            let Ok(permit) = permit else {
                incoming.refuse();
                continue;
            };
            let conns = self.begin_source_conn(key);
            let hub = self.clone();
            tokio::spawn(async move {
                let _conns = conns;
                let from = incoming.remote_address();
                let conn = match tokio::time::timeout(CONNECT_TIMEOUT, hub.arrive(incoming)).await {
                    Ok(Ok(conn)) => conn,
                    Ok(Err(e)) => {
                        debug!(%from, "refused a direct connection: {e:#}");
                        return;
                    }
                    Err(_) => {
                        debug!(%from, "a direct connection isn't expected by any session");
                        return;
                    }
                };
                // Delivered to a session: the global undelivered permit is released now;
                // the source concurrency slot stays until the delivered connection closes.
                drop(permit);
                let _ = conn.closed().await;
            });
        }
    }

    /// 控制端连过来：握手，按它证书的指纹交给在等它的会话（会话可能还没收到它的回答：等一会儿）
    async fn arrive(&self, incoming: quinn::Incoming) -> Result<Connection> {
        let conn = incoming.accept()?.await?;
        let fp = tls::peer_fingerprint(&conn).context("no client certificate")?;
        loop {
            let expected = self.expected.notified();
            let to = self.state.lock().unwrap().expecting.get(&fp).cloned();
            if let Some(to) = to {
                to.send(conn.clone())
                    .await
                    .ok()
                    .context("the session ended")?;
                return Ok(conn);
            }
            expected.await;
        }
    }
}

/// 会话的直连任务要的东西（[`crate::host::HostStreams`] 给）
pub(crate) struct Session {
    pub policy: RoutePolicy,
    pub link: HostLink,
    pub session_id: u64,
    /// 会话的两条路：直连通了接上去、断了拿下来，画面、声音走哪条由这里决定
    pub paths: Paths,
    /// 发探测（控制数据报，每条路各一个）
    pub datagrams: DatagramSender,
    /// 弹回来的探测：从哪条路来、发出的时刻（`ControllerDatagram::Echo`，读任务转过来的）
    pub echoes: mpsc::Receiver<(Via, u64)>,
    /// 直连上来的流、数据报交给会话
    pub feed: Feed,
    /// 发 [`HostMsg::Direct`]
    pub out: Outbox,
    /// 控制端的回答（[`rete_proto::session::ControllerMsg::Direct`]，读任务转过来的）
    pub answers: mpsc::Receiver<DirectOffer>,
    /// Who receives video acks (the platform's, available only after handshake confirmation): notify it on path changes
    pub acks: Arc<OnceLock<Arc<dyn Acks>>>,
    /// 直连断了要一个关键帧：交给会话
    pub keyframe: mpsc::WeakSender<Request>,
    /// Starts only after the controller confirms the handshake and the session starts: do not reveal local addresses before that
    pub started: Arc<Notify>,
}

/// 会话的直连任务（见模块说明）。会话结束时被丢掉
pub(crate) async fn run(mut s: Session) {
    // Relay only (e.g. TCP 443 relay): no candidate addresses, no hole punching, no waiting for answers, no direct path touched.
    if s.policy == RoutePolicy::RelayOnly || s.link.hub.punch.is_relay_only() {
        return;
    }
    s.started.notified().await;
    let mut round = 0;
    let mut failures = 0;
    loop {
        round += 1;
        let hub = s.link.hub.clone();
        let (ours, families) = candidates(
            &hub.endpoint,
            &hub.punch,
            &hub.relay,
            s.link.observed,
            round,
        )
        .await;
        debug!(
            session_id = s.session_id,
            round,
            ?ours,
            "offering a direct path"
        );
        // 先开始接受再发：控制端一收到就会连过来
        let offering = hub.offering();
        let token = rand::random();
        let offer = DirectOffer {
            round,
            addrs: ours,
            cert: hub.cert.fingerprint,
            punch: Some(token),
            observed: Some(families),
        };
        if s.out.send(&HostMsg::Direct(offer)).is_err() {
            return;
        }
        let conn = establish(&mut s, round, token).await;
        drop(offering);
        let used = match conn {
            Ok((conn, first)) => {
                info!(
                    session_id = s.session_id,
                    peer = %conn.remote_address(),
                    "direct connection established, media path not yet selected"
                );
                serve(&mut s, round, conn, first).await
            }
            Err(state) => {
                info!(
                    session_id = s.session_id,
                    round,
                    ?state,
                    "direct path attempt failed"
                );
                let _ = s.out.send(&HostMsg::PathReport(PathReport {
                    round,
                    state,
                    relay_us: None,
                    direct_us: None,
                }));
                false
            }
        };
        if used {
            failures = 0;
            tokio::time::sleep(RETRY_AFTER_LOSS).await;
            continue;
        }
        // 没连上，或者连上了却用不了：都算没打通，间隔越来越长（不能每轮都当成"通过又断了"，那样会一直重来）
        let Some(wait) = RETRY_AFTER_FAILURE.get(failures) else {
            info!(
                session_id = s.session_id,
                "no direct path, staying on the relay"
            );
            return;
        };
        failures += 1;
        debug!(
            session_id = s.session_id,
            round, "no direct path this round"
        );
        tokio::time::sleep(*wait).await;
    }
}

/// 等控制端回答这一轮、打洞、等它连过来。返回它用的那条连接和它在上面开的第一条流（见 [`chosen`]）
async fn establish(
    s: &mut Session,
    round: u32,
    token: [u8; 16],
) -> Result<(Connection, RecvStream), PathState> {
    let answer = tokio::time::timeout(ANSWER_TIMEOUT, async {
        loop {
            let a = s.answers.recv().await?;
            if a.round == round {
                return Some(a);
            }
        }
    })
    .await
    .ok()
    .flatten()
    .ok_or(PathState::NoAnswer)?;
    let hub = s.link.hub.clone();
    let (mut arrived, _expecting) = hub.expect(answer.cert);
    let addrs = usable(&answer.addrs, &hub.endpoint);
    if addrs.is_empty() {
        return Err(PathState::Unavailable);
    }
    debug!(session_id = s.session_id, ?addrs, "punching");
    let mut listening = hub.punch.listen_with(token, &addrs);
    let mut shots = hub.punch.shots(&addrs, answer.punch);
    let pick = chosen(&mut arrived);
    tokio::pin!(pick);
    let result = tokio::time::timeout(CONNECT_TIMEOUT, async {
        loop {
            tokio::select! {
                addr = shots.next(&mut listening.learned) => debug!(%addr, "punching the observed controller port"),
                c = &mut pick => return c,
            }
        }
    }).await.ok().flatten();
    result.ok_or_else(|| {
        if listening.heard() {
            PathState::HandshakeFailed
        } else {
            PathState::PunchFailed
        }
    })
}

/// 控制端连过来的直连里它用的那一条，和它在上面开的第一条流。
///
/// 它往本端的每个地址都发起连接，好几个地址通到这里时（同一台电脑的不同地址、局域网的 IPv4 和 IPv6……）会连上好几条。
/// 它用它那边先连上的那条，马上在上面开控制通道，其余的关掉；这边要是也拿先连上的那条，两边的"先"不一定是同一条：
/// 这边用着它已经关掉的那条，它用着这边不要的那条，直连通了却用不上。所以这边等的是第一条开了流的连接。
/// 其余的连接随之丢掉（关掉）。`arrived` 没有连接要来了时返回 `None`
async fn chosen(arrived: &mut mpsc::Receiver<Connection>) -> Option<(Connection, RecvStream)> {
    let mut opened = JoinSet::new();
    loop {
        tokio::select! {
            Some(conn) = arrived.recv() => {
                opened.spawn(async move {
                    let first = conn.accept_uni().await;
                    (conn, first)
                });
            }
            // 只匹配 `Some(_)`：没被选中、被关掉的连接不能让这个分支在这一轮 select 里停用（见 lanes 的 Router::run）
            Some(r) = opened.join_next() => {
                if let Ok((conn, Ok(first))) = r {
                    return Some((conn, first));
                }
            }
            else => return None,
        }
    }
}

/// 直连通着的时候：两条路上探测，按 [`Selector`] 换路，直到直连断了。`first`：控制端在它上面开的第一条流。
/// 本端的通道开不了（直连没用上）时返回 false
async fn serve(s: &mut Session, round: u32, conn: Connection, first: RecvStream) -> bool {
    let mut tasks = JoinSet::new();
    tasks.spawn(accept_direct(
        conn.clone(),
        s.session_id,
        s.feed.clone(),
        Some(first),
    ));
    match open_lane(&conn, s.session_id, SessionLane::Control).await {
        Ok(send) => {
            tasks.spawn(s.paths.attach(conn.clone(), send));
        }
        Err(e) => {
            warn!(
                session_id = s.session_id,
                "can't open the direct lanes: {e:#}"
            );
            conn.close(0u32.into(), b"lanes");
            return false;
        }
    }
    // 直连已接上，但还没有量过往返时延，媒体仍走中转。
    select_media(s, Via::Relay);
    let mut sel = Selector::new(s.policy);
    let connected = Instant::now();
    let mut last_report: Option<(PathReport, Instant)> = None;
    // 往这条直连上写画面失败了（之前报告的都是别的直连的）
    let mut broken = s.paths.broken();
    let mut tick = tokio::time::interval(PROBE_EVERY);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        let switch = tokio::select! {
            _ = tick.tick() => {
                // 两条路上各发一个探测，控制端从同一条路弹回来
                let probe = HostDatagram::Probe { t: now_us() };
                s.datagrams.send_on(Via::Relay, &probe);
                s.datagrams.send_on(Via::Direct, &probe);
                sel.decide(Instant::now())
            }
            e = s.echoes.recv() => {
                let Some((via, t)) = e else { break };
                let rtt = now_us().saturating_sub(t) as f64 / 1000.0;
                sel.sample(via, rtt, Instant::now());
                continue;
            }
            r = broken.changed() => {
                if r.is_err() {
                    break;
                }
                Some(sel.broken(Instant::now()))
            }
            e = conn.closed() => {
                info!(session_id = s.session_id, "direct path closed: {e}");
                break;
            }
        };
        if let Some(sw) = switch {
            info!(
                session_id = s.session_id,
                to = ?sw.to,
                lost = sw.lost,
                relay_ms = ?sel.rtt(Via::Relay),
                direct_ms = ?sel.rtt(Via::Direct),
                "video and audio switch paths"
            );
            apply(s, sw);
        }
        let now = Instant::now();
        let mut report = sel.report(round, now);
        if report.state == PathState::Measuring
            && now.duration_since(connected) >= Duration::from_secs(3)
        {
            report.state = PathState::Standby;
        }
        if last_report.is_none_or(|(old, sent)| {
            old.state != report.state
                || (old != report && now.duration_since(sent) >= Duration::from_secs(2))
        }) {
            if last_report.is_none_or(|(old, _)| old.state != report.state) {
                info!(session_id = s.session_id, ?report, "direct path status");
            }
            let _ = s.out.send(&HostMsg::PathReport(report));
            last_report = Some((report, now));
        }
    }
    if sel.media() == Via::Direct {
        apply(
            s,
            Switch {
                to: Via::Relay,
                lost: true,
            },
        );
    }
    s.paths.detach();
    conn.close(0u32.into(), b"closed");
    true
}

/// 控制通道可靠有序，且中转上始终有一份。即使直连刚断、画面不动，控制端也能跟上选路。
fn select_media(s: &Session, via: Via) {
    let direct = s.paths.set_media(via);
    let _ = s.out.send(&HostMsg::MediaPath { direct });
}

/// 换路：画面、声音的写任务下一帧走新的路，告诉平台的码率控制（新的路时延不一样；断了的话在途的帧不会确认了），
/// 断了的话要一个关键帧（接收端不再等断在直连上的帧）
fn apply(s: &Session, sw: Switch) {
    select_media(s, sw.to);
    if let Some(acks) = s.acks.get() {
        acks.path_changed(sw.lost);
    }
    if sw.lost
        && let Some(tx) = s.keyframe.upgrade()
    {
        let _ = tx.try_send(Request::Keyframe(None));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::direct::socket::test_support;
    use crate::tests::quic_pair;
    use std::net::Ipv4Addr;

    #[test]
    fn direct_hub_limits_are_frozen() {
        assert_eq!(SOURCE_PER_MINUTE, 20);
        assert_eq!(SOURCE_WINDOW, Duration::from_secs(60));
        assert_eq!(SOURCE_MAX_CONNS, 128);
        assert_eq!(MAX_ARRIVING, 8);
    }

    #[test]
    fn source_key_groups_ipv6_by_64_and_canonicalizes_v4_mapped() {
        let a: SocketAddr = "[2001:db8:1:2::1]:5000".parse().unwrap();
        let b: SocketAddr = "[2001:db8:1:2:ffff::9]:6000".parse().unwrap();
        let c: SocketAddr = "[2001:db8:1:3::1]:5000".parse().unwrap();
        assert_eq!(source_key(a), source_key(b));
        assert_ne!(source_key(a), source_key(c));
        let mapped: SocketAddr = "[::ffff:203.0.113.9]:5000".parse().unwrap();
        assert_eq!(source_key(mapped), "203.0.113.9".parse::<IpAddr>().unwrap());
    }

    #[tokio::test]
    async fn source_attempts_allow_twenty_per_minute_and_count_rejections() {
        tokio::time::pause();
        let mut limits = SourceLimits::default();
        let key: IpAddr = "203.0.113.9".parse().unwrap();
        let now = Instant::now();
        for _ in 0..SOURCE_PER_MINUTE {
            assert!(limits.attempt(key, now));
        }
        // 21st at the same instant is rejected, but still counted.
        assert!(!limits.attempt(key, now));
        assert_eq!(limits.recent.get(&key).unwrap().len(), 21);
        // Another source is independent.
        assert!(limits.attempt("203.0.113.10".parse().unwrap(), now));
        // Sliding window: after 60 seconds the old hits slide out.
        tokio::time::advance(SOURCE_WINDOW).await;
        assert!(limits.attempt(key, Instant::now()));
    }

    /// Concurrent connections on the source are capped at 128 even after the
    /// per-minute window empties, and closing one frees a slot.
    #[tokio::test]
    async fn source_concurrent_connections_cap_at_128() {
        tokio::time::pause();
        let mut limits = SourceLimits::default();
        let key: IpAddr = "203.0.113.20".parse().unwrap();
        for i in 0..SOURCE_MAX_CONNS {
            if i > 0 && i % SOURCE_PER_MINUTE == 0 {
                tokio::time::advance(SOURCE_WINDOW + Duration::from_secs(1)).await;
            }
            assert!(limits.attempt(key, Instant::now()));
            *limits.conns.entry(key).or_default() += 1;
        }
        tokio::time::advance(SOURCE_WINDOW + Duration::from_secs(1)).await;
        let now = Instant::now();
        assert!(!limits.attempt(key, now));
        assert_eq!(limits.conns.get(&key), Some(&SOURCE_MAX_CONNS));
        *limits.conns.get_mut(&key).unwrap() -= 1;
        assert!(limits.attempt(key, now));
    }

    /// Counting happens at QUIC accept and rejected attempts count: 20 attempts
    /// refused for lack of an offering session still exhaust the source minute.
    #[tokio::test]
    async fn direct_hub_counts_rejected_quic_accepts_per_source() {
        let (relay, _relay_peer) = quic_pair().await;
        let (socket, punch, runtime) = crate::direct::bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let endpoint = Endpoint::new_with_abstract_socket(
            quinn::EndpointConfig::default(),
            None,
            socket,
            runtime,
        )
        .unwrap();
        let (hub, _task) = DirectHub::start(&endpoint, &punch, &relay).unwrap();
        let local = hub.endpoint.local_addr().unwrap();
        let addr = if local.ip().is_unspecified() {
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), local.port())
        } else {
            local
        };
        let host_fp = hub.cert.fingerprint;
        let client_cert = Cert::generate().unwrap();
        let client_endpoint = Endpoint::client("127.0.0.1:0".parse().unwrap()).unwrap();
        let cfg = tls::client_config(&client_cert, host_fp).unwrap();
        let refused = || {
            let cfg = cfg.clone();
            let client_endpoint = client_endpoint.clone();
            async move {
                let connecting = client_endpoint.connect_with(cfg, addr, tls::SERVER_NAME);
                match connecting {
                    Ok(connecting) => {
                        matches!(
                            tokio::time::timeout(Duration::from_secs(2), connecting).await,
                            Ok(Err(_))
                        )
                    }
                    Err(_) => true,
                }
            }
        };
        for i in 0..SOURCE_PER_MINUTE {
            assert!(
                refused().await,
                "attempt {i} should be refused without offering"
            );
        }
        let _offering = hub.offering();
        // With an offering session the 21st is still refused at QUIC accept by the per-minute cap.
        assert!(refused().await, "the 21st attempt must be rate limited");
        let key = source_key(addr);
        let sources = hub.sources.lock().unwrap();
        assert_eq!(sources.recent.get(&key).map(VecDeque::len), Some(21));
        assert_eq!(sources.conns.get(&key), None);
    }

    /// An accepted direct connection counts toward the source concurrency until it closes.
    #[tokio::test]
    async fn direct_hub_tracks_accepted_connection_until_closed() {
        let (relay, _relay_peer) = quic_pair().await;
        let (socket, punch, runtime) = crate::direct::bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let endpoint = Endpoint::new_with_abstract_socket(
            quinn::EndpointConfig::default(),
            None,
            socket,
            runtime,
        )
        .unwrap();
        let (hub, _task) = DirectHub::start(&endpoint, &punch, &relay).unwrap();
        let local = hub.endpoint.local_addr().unwrap();
        let addr = if local.ip().is_unspecified() {
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), local.port())
        } else {
            local
        };
        let _offering = hub.offering();
        let client_cert = Cert::generate().unwrap();
        let (mut arrived, _expecting) = hub.expect(client_cert.fingerprint);
        let client_endpoint = Endpoint::client("127.0.0.1:0".parse().unwrap()).unwrap();
        let cfg = tls::client_config(&client_cert, hub.cert.fingerprint).unwrap();
        let client = client_endpoint
            .connect_with(cfg, addr, tls::SERVER_NAME)
            .unwrap()
            .await
            .unwrap();
        let host_conn = tokio::time::timeout(Duration::from_secs(2), arrived.recv())
            .await
            .unwrap()
            .unwrap();
        let key = source_key(addr);
        assert!(
            hub.sources
                .lock()
                .unwrap()
                .conns
                .get(&key)
                .copied()
                .unwrap_or(0)
                >= 1,
            "the accepted connection is counted"
        );
        drop(host_conn);
        client.close(0u32.into(), b"bye");
        tokio::time::timeout(Duration::from_secs(5), async {
            while hub.sources.lock().unwrap().conns.get(&key).is_some() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("closing the connection released its source concurrency slot");
    }

    /// The global undelivered permit is released on handoff: more than 8 delivered
    /// connections from one source are accepted concurrently and counted per source.
    #[tokio::test]
    async fn direct_hub_accepts_more_than_eight_delivered_connections() {
        let (relay, _relay_peer) = quic_pair().await;
        let (socket, punch, runtime) = crate::direct::bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let endpoint = Endpoint::new_with_abstract_socket(
            quinn::EndpointConfig::default(),
            None,
            socket,
            runtime,
        )
        .unwrap();
        let (hub, _task) = DirectHub::start(&endpoint, &punch, &relay).unwrap();
        let local = hub.endpoint.local_addr().unwrap();
        let addr = if local.ip().is_unspecified() {
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), local.port())
        } else {
            local
        };
        let _offering = hub.offering();
        let client_endpoint = Endpoint::client("127.0.0.1:0".parse().unwrap()).unwrap();
        let mut clients = Vec::new();
        let mut host_conns = Vec::new();
        let mut expecting = Vec::new();
        for i in 0..=MAX_ARRIVING {
            let cert = Cert::generate().unwrap();
            let (mut arrived, guard) = hub.expect(cert.fingerprint);
            let cfg = tls::client_config(&cert, hub.cert.fingerprint).unwrap();
            let client = client_endpoint
                .connect_with(cfg, addr, tls::SERVER_NAME)
                .unwrap()
                .await
                .unwrap_or_else(|e| panic!("delivered connection {i} was refused: {e}"));
            let host_conn = tokio::time::timeout(Duration::from_secs(2), arrived.recv())
                .await
                .unwrap()
                .unwrap();
            clients.push(client);
            host_conns.push(host_conn);
            expecting.push(guard);
            for _ in 0..20 {
                tokio::task::yield_now().await;
            }
        }
        let key = source_key(addr);
        assert_eq!(
            hub.sources.lock().unwrap().conns.get(&key),
            Some(&(MAX_ARRIVING + 1))
        );
    }

    /// 控制端从两个地址都连上了：先到这边的那条它没选（还没来得及关），它在后到的那条上开了控制通道。
    /// 这边要用后那条，而不是先连上的那条（那样两边用的不是同一条，直连通了却用不上）
    #[tokio::test]
    async fn the_host_uses_the_connection_the_controller_chose() {
        let (_ignored, first) = quic_pair().await;
        let (picked, second) = quic_pair().await;
        let want = second.stable_id();
        let (tx, mut arrived) = mpsc::channel(1);
        tokio::spawn(async move {
            tx.send(first).await.unwrap();
            tx.send(second).await.unwrap();
        });
        let controller = async {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let mut lane = picked.open_uni().await.unwrap();
            lane.write_all(b"lane").await.unwrap();
            lane
        };
        let (got, _lane) = tokio::join!(
            tokio::time::timeout(Duration::from_secs(5), chosen(&mut arrived)),
            controller
        );
        let (conn, mut stream) = got.unwrap().unwrap();
        assert_eq!(conn.stable_id(), want);
        let mut b = [0u8; 4];
        stream.read_exact(&mut b).await.unwrap();
        assert_eq!(&b, b"lane");
    }

    /// 一条连接也没来、也不会再来了：不等
    #[tokio::test]
    async fn no_connection_no_choice() {
        let (tx, mut arrived) = mpsc::channel::<Connection>(1);
        drop(tx);
        assert!(chosen(&mut arrived).await.is_none());
    }

    #[tokio::test]
    async fn relay_only_host_skips_candidates_offers_and_punching() {
        let ((socket, punch, runtime), sends, _) = test_support::relay_only_bound();
        let endpoint = Endpoint::new_with_abstract_socket(
            quinn::EndpointConfig::default(),
            None,
            socket,
            runtime,
        )
        .unwrap();
        let (relay, _relay_peer) = quic_pair().await;
        let (hub, mut hub_task) = DirectHub::start(&endpoint, &punch, &relay).unwrap();
        assert!(hub.punch.is_relay_only());
        let paths = Paths::new(relay);
        let (out, _control, _bulk) = crate::host::queue::channel();
        let (answers_tx, answers) = mpsc::channel(1);
        let (_echoes_tx, echoes) = mpsc::channel(1);
        let (keyframe_tx, _keyframe_rx) = mpsc::channel::<Request>(1);
        let session = run(Session {
            policy: RoutePolicy::Auto,
            link: HostLink {
                hub,
                observed: "192.0.2.1:5000".parse().unwrap(),
            },
            session_id: 1,
            paths: paths.clone(),
            datagrams: DatagramSender::new(1, paths.clone(), crate::secure::test_lane(true).0),
            echoes,
            feed: crate::lanes::Inbox::new().feed,
            out,
            answers,
            acks: Arc::new(OnceLock::new()),
            keyframe: keyframe_tx.downgrade(),
            started: Arc::new(Notify::new()),
        });
        tokio::time::timeout(Duration::from_secs(1), session)
            .await
            .expect("relay-only host task returns without waiting for started");
        assert!(paths.direct().is_none());
        assert!(paths.media().is_none());
        assert_eq!(
            test_support::sends(&sends),
            0,
            "relay-only host must not discover candidates, send punch packets, or open a path"
        );
        // No answers are awaited: the receiver was dropped when the task returned.
        assert!(
            answers_tx
                .try_send(DirectOffer {
                    round: 1,
                    addrs: vec!["192.0.2.1:5000".parse().unwrap()],
                    cert: [1; 32],
                    punch: Some([2; 16]),
                    observed: Some(1),
                })
                .is_err()
        );
        // The hub's accept loop is idle in relay-only mode.
        assert!(
            tokio::time::timeout(Duration::from_millis(50), &mut hub_task.0)
                .await
                .is_err()
        );
    }
}
