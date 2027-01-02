//! QUIC 连接与信令握手（被控端与控制端共用）。
//!
//! # 服务器证书
//!
//! 配置了指纹（[`Trust::Pinned`]）就只认那一个。没有配置时**第一次连上时记下服务器的指纹**（[`Trust::FirstUse`]，
//! 由各端的 [`TrustStore`] 保存），之后只认它，证书变了就报 [`Problem::CertMismatch`]：
//! 第一次连接之后，中间人就冒充不了服务器了。记下的指纹跟着服务器地址走，换了服务器重新记。
//!
//! # 地址
//!
//! 服务器的域名可能同时有 IPv6 和 IPv4 地址，而本机不一定能用 IPv6：按 RFC 8305（Happy Eyeballs）
//! 把两种地址交替排好，每隔 250 ms 多试一个，先连上的那个胜出。
//!
//! # 直连
//!
//! 连中转的 UDP socket 也是打洞、直连用的那一个（服务器看到的就是它在 NAT 上的映射，见 [`crate::direct`]）：
//! [`Signal`] 带着它的 [`Endpoint`] 和 [`Punch`]。被控端在它上面接受控制端连过来的直连（[`crate::direct::DirectHub`]）。
//!
//! # Dedicated TCP 443 relay
//!
//! With an address written as `tcp443://host:443`, connect to the relay only over TCP 443 (quinn runs on the
//! socket provided by `crate::tcp443`), never falling back to UDP, with no observation of the other address family. [`Trust::Pinned`] must be configured explicitly;
//! the first-seen certificate is not recorded (no TOFU).

use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::wire::read_frame;
use anyhow::{Context, Result, anyhow, bail};
use quinn::crypto::rustls::QuicClientConfig;
use quinn::{
    ClientConfig, Connection, Endpoint, EndpointConfig, RecvStream, SendStream, TransportConfig,
    VarInt,
};
use rete_proto::framing;
use rete_proto::signal::{ClientHello, ClientMsg, ServerHello};
use rete_proto::{ALPN, MAX_SIGNAL_MSG, Role, SIGNAL_VERSION};
use rustls::DigitallySignedStruct;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::task::JoinSet;
use tracing::{info, warn};

use crate::direct::Punch;
use crate::problem::Problem;

/// Validate a stored relay address, requiring brackets around IPv6 literals.
pub fn valid_stored_relay_address(server: &str) -> bool {
    let Some((host, port)) = server.rsplit_once(':') else { return false };
    if !port.bytes().all(|b| b.is_ascii_digit()) || !matches!(port.parse::<u16>(), Ok(1..)) {
        return false;
    }
    if let Some(ip) = host.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        let valid = |b: u8| b.is_ascii_alphanumeric() || b"-._~".contains(&b);
        let ip = match ip.split_once('%') {
            Some((ip, zone)) if !zone.is_empty() && zone.bytes().all(valid) => ip,
            Some(_) => return false,
            None => ip,
        };
        return ip.parse::<std::net::Ipv6Addr>().is_ok();
    }
    // Dotted numeric input must be a complete IPv4 literal.
    if host.contains('.') && host.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return host.parse::<std::net::Ipv4Addr>().is_ok();
    }
    let name = host.strip_suffix('.').unwrap_or(host);
    name.len() <= 253
        && name.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label.chars().all(|c| c.is_alphanumeric() || c == '-')
        })
}

const TCP443_PREFIX: &str = "tcp443://";
const TCP443_PORT: &str = "443";
const TCP443_ADDRESS_GUIDANCE: &str = "TCP 443 전용 중계 주소는 tcp443://호스트:443 형식이어야 합니다(IPv6 리터럴은 대괄호로 묶습니다). 예: tcp443://relay.example.com:443 또는 tcp443://[2001:db8::1]:443.";
const TCP443_PIN_REQUIRED: &str = "TCP 443 전용(tcp443://) 중계는 서버 인증서 지문(fingerprint)을 명시적으로 고정(Trust::Pinned)해야 합니다. 빈 지문(TOFU)으로는 연결할 수 없으며 UDP로 대체하지 않습니다.";
const UNSUPPORTED_SCHEME_GUIDANCE: &str = "전송 방식이 포함된 중계 주소는 지원하지 않습니다. TCP 443 전용 모드는 tcp443://호스트:443 형식으로 입력하세요. UDP가 허용된 환경에서 중계 주소를 호스트:포트 형식으로 입력하세요.";

/// Transport mode of the relay connection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Transport {
    /// Default UDP (address `host:port`)
    Udp,
    /// Explicit `tcp443://host:443`: TCP 443 only
    Tcp443,
}

impl Transport {
    /// Parse the explicit transport mode. `tcp443://host:443` is the only supported prefix;
    /// other `scheme://` forms remain unsupported, and unprefixed addresses keep the original UDP default.
    fn parse(server: &str) -> std::result::Result<Self, String> {
        if let Some(rest) = server.strip_prefix(TCP443_PREFIX) {
            let port_ok = rest
                .rsplit_once(':')
                .is_some_and(|(_, port)| port == TCP443_PORT);
            if !port_ok || !valid_stored_relay_address(rest) {
                return Err(TCP443_ADDRESS_GUIDANCE.to_string());
            }
            return Ok(Self::Tcp443);
        }
        if server.contains("://") {
            return Err(UNSUPPORTED_SCHEME_GUIDANCE.to_string());
        }
        Ok(Self::Udp)
    }

    /// The `host:port` after stripping the transport prefix, for parsing and logging.
    fn address<'a>(self, server: &'a str) -> &'a str {
        match self {
            Self::Udp => server,
            Self::Tcp443 => server.strip_prefix(TCP443_PREFIX).unwrap_or(server),
        }
    }
}

/// 连接中转服务器所需的配置：桌面客户端编译进程序，网页控制台从环境变量读取。
#[derive(Clone)]
pub struct LinkConfig {
    /// Relay server address: `host:port` (UDP), or `tcp443://host:443` (TCP only, pinned fingerprint required)
    pub server: String,
    /// 怎样校验服务器的证书（见模块说明）
    pub trust: Trust,
    /// 告诉服务器的本机名称（被控端的托盘里显示"谁在控制"），空字符串表示不知道
    pub name: String,
    /// 本机操作系统，仅用于展示
    pub os: String,
}

impl std::fmt::Debug for LinkConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LinkConfig")
            .field("server", &self.server)
            .field("pinned", &self.pinned())
            .field("name", &self.name)
            .field("os", &self.os)
            .finish()
    }
}

/// 怎样校验中转服务器的证书
#[derive(Clone)]
pub enum Trust {
    /// 配置了指纹：只认这一个
    Pinned([u8; 32]),
    /// 没有配置：第一次连上时记下服务器的指纹，之后只认它（Trust On First Use）
    FirstUse(Arc<dyn TrustStore>),
}

/// 第一次连上服务器时记下的证书指纹存在哪里（桌面版是 config.toml，Android 是应用的设置，网页控制台是数据目录里的文件）
pub trait TrustStore: Send + Sync + 'static {
    /// 之前为 `server` 记下的指纹
    fn load(&self, server: &str) -> Option<[u8; 32]>;
    /// Load a fingerprint, distinguishing a store failure from a missing entry.
    fn load_checked(&self, server: &str) -> anyhow::Result<Option<[u8; 32]>> {
        Ok(self.load(server))
    }
    /// 第一次连上 `server`：记下它的指纹
    fn save(&self, server: &str, fp: [u8; 32]);
}

/// 只记在内存里的 [`TrustStore`]（本次运行有效；测试、没有地方保存时用）
#[derive(Default)]
pub struct MemoryTrust(Mutex<Option<(String, [u8; 32])>>);

impl MemoryTrust {
    /// 预先知道的指纹（之前保存下来的），`server` 换了就不算数
    pub fn with(server: &str, fp: Option<[u8; 32]>) -> Self {
        Self(Mutex::new(fp.map(|fp| (server.to_string(), fp))))
    }
}

impl TrustStore for MemoryTrust {
    fn load(&self, server: &str) -> Option<[u8; 32]> {
        match &*self.0.lock().unwrap() {
            Some((s, fp)) if s == server => Some(*fp),
            _ => None,
        }
    }

    fn save(&self, server: &str, fp: [u8; 32]) {
        *self.0.lock().unwrap() = Some((server.to_string(), fp));
    }
}

impl LinkConfig {
    /// `fingerprint`：服务器日志里打印的 64 位十六进制指纹（允许用 `:` 或空白分隔）。
    /// 空字符串表示没有配置：第一次连上时记下服务器的指纹（先只记在内存里，用 [`LinkConfig::with_store`] 换成能保存下来的）。
    pub fn new(
        server: impl Into<String>,
        fingerprint: &str,
        name: impl Into<String>,
        os: impl Into<String>,
    ) -> Result<Self> {
        let trust = match parse_fingerprint(fingerprint)? {
            Some(fp) => Trust::Pinned(fp),
            None => Trust::FirstUse(Arc::new(MemoryTrust::default())),
        };
        Ok(Self {
            server: server.into(),
            trust,
            name: name.into(),
            os: os.into(),
        })
    }

    /// 没有配置指纹时，第一次连上时记下的指纹存进 `store`（配置了指纹时不用它）
    pub fn with_store(mut self, store: Arc<dyn TrustStore>) -> Self {
        if let Trust::FirstUse(_) = self.trust {
            self.trust = Trust::FirstUse(store);
        }
        self
    }

    /// 是否配置了固定的指纹（否则是第一次连上时记下的，见模块说明）
    pub fn pinned(&self) -> bool {
        matches!(self.trust, Trust::Pinned(_))
    }

    /// 这次连接认哪个指纹：配置的，或者之前记下的；`None` 表示第一次连接，记下对方的
    fn expected(&self) -> Result<Option<[u8; 32]>> {
        match &self.trust {
            Trust::Pinned(fp) => Ok(Some(*fp)),
            Trust::FirstUse(store) => store.load_checked(&self.server),
        }
    }
}

/// 指纹写成 64 位小写十六进制（保存、日志里用）
pub fn format_fingerprint(fp: &[u8; 32]) -> String {
    fp.iter().map(|b| format!("{b:02x}")).collect()
}

/// Parse 64 hex digits with optional colons and ASCII whitespace. Blank input means no pin.
pub fn parse_fingerprint(s: &str) -> Result<Option<[u8; 32]>> {
    if let Some(c) = s
        .chars()
        .find(|c| !c.is_ascii_hexdigit() && *c != ':' && !c.is_ascii_whitespace())
    {
        bail!("the server certificate fingerprint contains {c:?}: expected 64 hex digits");
    }
    let hex: Vec<u8> = s.bytes().filter(u8::is_ascii_hexdigit).collect();
    if hex.is_empty() && !s.contains(':') {
        return Ok(None);
    }
    if hex.len() != 64 {
        bail!(
            "the server certificate fingerprint must be 64 hex digits, got {}",
            hex.len()
        );
    }
    let mut out = [0u8; 32];
    for (b, pair) in out.iter_mut().zip(hex.chunks(2)) {
        *b = u8::from_str_radix(std::str::from_utf8(pair)?, 16)?;
    }
    Ok(Some(out))
}

/// 与服务器的连接状态（托盘 / 控制台按各自的界面语言显示）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum ServerState {
    Connecting,
    Connected,
    /// 断开的原因（类型，由托盘 / 控制台按各自的界面语言显示）
    Disconnected {
        reason: Problem,
    },
}

/// 连接状态变化的回调
pub type Report = Arc<dyn Fn(ServerState) + Send + Sync>;

pub struct Signal {
    pub conn: Connection,
    pub send: SendStream,
    pub recv: RecvStream,
    /// 一次粘贴经中转最多传多少（剪贴板里的文件，见 `rete_proto::files`）：`None` 不限
    pub file_limit: Option<u64>,
    /// 连服务器的 endpoint：直连也用它（同一个 socket，见模块说明的"直连"）
    pub endpoint: Endpoint,
    /// 从这个 socket 发打洞包
    pub punch: Punch,
}

/// 数据报的发送缓冲（见 [`transport_config`]），直连也一样
pub(crate) const DATAGRAM_SEND_BUFFER: usize = 16 * 1024;

pub fn transport_config() -> TransportConfig {
    let mut t = TransportConfig::default();
    // 服务器不开双向流（信令流是客户端开的）；会话的通道是服务器转过来的单向流，每个会话每端几条，
    // 画面每帧一条（见 rete_proto::session 的"帧流"），控制台同时开着好几个会话
    t.max_concurrent_bidi_streams(VarInt::from_u32(0));
    t.max_concurrent_uni_streams(VarInt::from_u32(1024));
    // 短保活间隔：既能防止 NAT 映射过期，也能让掉线在 10 秒内被发现并重连
    t.max_idle_timeout(Some(Duration::from_secs(10).try_into().unwrap()));
    t.keep_alive_interval(Some(Duration::from_secs(2)));
    t.stream_receive_window(VarInt::from_u32(16 * 1024 * 1024));
    t.receive_window(VarInt::from_u32(64 * 1024 * 1024));
    t.send_window(64 * 1024 * 1024);
    // 限制声音和控制数据报的排队时延。
    t.datagram_send_buffer_size(DATAGRAM_SEND_BUFFER);
    t.congestion_controller_factory(Arc::new(quinn::congestion::BbrConfig::default()));
    t
}

/// 一次连接尝试的证书校验结果（TLS 错误经过 QUIC 之后只剩一段文字，用这些来可靠地识别）
#[derive(Default)]
struct Seen {
    /// 证书指纹不符
    mismatch: AtomicBool,
    /// 服务器出示的证书的指纹
    fp: Mutex<Option<[u8; 32]>>,
}

/// `expected`：只认这个指纹；`None` 表示第一次连接，什么证书都接受（指纹记在 `seen` 里）
fn client_config(expected: Option<[u8; 32]>, seen: Arc<Seen>) -> Result<ClientConfig> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut tls = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(PinnedVerifier {
            provider,
            pin: expected,
            seen,
        }))
        .with_no_client_auth();
    tls.alpn_protocols = vec![ALPN.to_vec()];
    let mut cfg = ClientConfig::new(Arc::new(QuicClientConfig::try_from(tls)?));
    cfg.transport_config(Arc::new(transport_config()));
    Ok(cfg)
}

/// 解析服务器地址，返回 (全部地址，按连接的先后排好, SNI)。
async fn resolve(addr: &str) -> Result<(Vec<SocketAddr>, String)> {
    let transport = if addr.starts_with(TCP443_PREFIX) {
        Transport::Tcp443
    } else {
        Transport::Udp
    };
    let addr = transport.address(addr);
    let host = addr
        .rsplit_once(':')
        .map(|(h, _)| h)
        .unwrap_or(addr)
        .trim_matches(['[', ']']);
    let sni = if host.parse::<std::net::IpAddr>().is_ok() {
        "rete".to_string()
    } else {
        host.to_string()
    };
    // When the local loopback trial is enabled: accept only numeric IPv4 UDP addresses exactly matching the installed relay, and do not call the system resolver.
    // Local trial hooks live only in the full direct module (not the profile-agent stub).
    #[cfg(all(feature = "test-hooks", not(feature = "profile-agent")))]
    if let Some(relay) =
        crate::direct::local_trial::validate_connect(addr, transport == Transport::Udp)
            .map_err(|error| anyhow!(error))?
    {
        return Ok((vec![relay], sni));
    }
    let guidance = || {
        format!(
            "중계 DNS 조회 실패 ({addr}). 중계 주소와 포트, 사내 DNS의 A/AAAA 레코드를 확인하세요."
        )
    };
    let addrs: Vec<SocketAddr> =
        tokio::time::timeout(CONNECT_TIMEOUT, tokio::net::lookup_host(addr))
            .await
            .with_context(guidance)?
            .with_context(guidance)?
            .collect();
    if addrs.is_empty() {
        bail!("{}. 사용할 수 있는 IP 주소가 없습니다.", guidance());
    }
    Ok((interleave(addrs), sni))
}

/// RFC 8305：去掉重复的地址，IPv6 和 IPv4 交替排列，系统给的第一个地址的类型排在前面
fn interleave(addrs: Vec<SocketAddr>) -> Vec<SocketAddr> {
    let mut unique: Vec<SocketAddr> = Vec::with_capacity(addrs.len());
    for a in addrs {
        if !unique.contains(&a) {
            unique.push(a);
        }
    }
    let first_v6 = unique.first().is_some_and(SocketAddr::is_ipv6);
    let (mut a, mut b): (Vec<_>, Vec<_>) =
        unique.into_iter().partition(|x| x.is_ipv6() == first_v6);
    a.reverse();
    b.reverse();
    let mut out = Vec::with_capacity(a.len() + b.len());
    while let Some(x) = a.pop() {
        out.push(x);
        if let Some(y) = b.pop() {
            out.push(y);
        }
    }
    out.extend(b.into_iter().rev());
    out
}

/// 连上了的一个地址：endpoint、打洞用的句柄、连接、对方证书的指纹
type Attempt = (Endpoint, Punch, Connection, [u8; 32]);

/// 连上服务器的一个地址（QUIC + TLS）
async fn attempt(
    addr: SocketAddr,
    sni: Arc<str>,
    expected: Option<[u8; 32]>,
    mismatch: Arc<AtomicBool>,
    transport: Transport,
) -> Result<Attempt> {
    // When the local loopback trial is enabled, reuse the same validation (prevents sealing or switching to TCP/name after validation, and rejects non-local relays).
    // Local trial hooks live only in the full direct module (not the profile-agent stub).
    #[cfg(all(feature = "test-hooks", not(feature = "profile-agent")))]
    crate::direct::local_trial::validate_connect(&addr.to_string(), transport == Transport::Udp)
        .map_err(|error| anyhow!(error))?;
    let seen = Arc::new(Seen::default());
    let (socket, punch, runtime) = match transport {
        Transport::Udp => crate::direct::bind(addr).context("can't create a UDP socket")?,
        Transport::Tcp443 => {
            let relay = crate::tcp443::connect(addr).await.with_context(|| {
                format!(
                    "중계 TCP 443 연결을 열지 못했습니다 ({addr}). 중계 주소와 TCP 443 방화벽을 확인하세요."
                )
            })?;
            crate::direct::relay_only(relay).context("can't create a TCP 443 relay socket")?
        }
    };
    let mut endpoint =
        Endpoint::new_with_abstract_socket(EndpointConfig::default(), None, socket, runtime)
            .context("can't create a QUIC endpoint")?;
    endpoint.set_default_client_config(client_config(expected, seen.clone())?);
    let result = endpoint.connect(addr, &sni)?.await;
    if seen.mismatch.load(Ordering::Relaxed) {
        mismatch.store(true, Ordering::Relaxed);
    }
    let conn = result.with_context(|| {
        let transport = match transport {
            Transport::Udp => "QUIC",
            Transport::Tcp443 => "TCP/QUIC",
        };
        format!(
            "중계 {transport} 연결을 확인하지 못했습니다 ({addr}). 중계 주소와 서버 실행 상태를 확인하세요."
        )
    })?;
    let fp = seen.fp.lock().unwrap().ok_or_else(|| {
        anyhow!(
            "중계 인증서를 확인할 수 없습니다 ({addr}). 관리자에게 중계 인증서 설정을 확인하세요."
        )
    })?;
    Ok((endpoint, punch, conn, fp))
}

/// Happy Eyeballs（RFC 8305）：按顺序每隔 250 ms 多试一个地址（前一个失败了马上试下一个），
/// 先连上的胜出，其余的取消
async fn connect_any(
    server: &str,
    addrs: Vec<SocketAddr>,
    sni: String,
    expected: Option<[u8; 32]>,
    mismatch: Arc<AtomicBool>,
    transport: Transport,
) -> Result<Attempt> {
    const STAGGER: Duration = Duration::from_millis(250);
    type Attempts = JoinSet<Result<Attempt>>;
    let sni: Arc<str> = sni.into();
    let mut next = addrs.into_iter();
    let mut tasks: Attempts = JoinSet::new();
    let mut last_err: Option<anyhow::Error> = None;
    let spawn = |tasks: &mut Attempts, addr: SocketAddr| {
        tasks.spawn(attempt(
            addr,
            sni.clone(),
            expected,
            mismatch.clone(),
            transport,
        ));
    };
    if let Some(addr) = next.next() {
        spawn(&mut tasks, addr);
    }
    let deadline = tokio::time::sleep(CONNECT_TIMEOUT);
    tokio::pin!(deadline);
    loop {
        let stagger = tokio::time::sleep(STAGGER);
        tokio::select! {
            _ = &mut deadline => {
                let problem = relay_timeout(server, transport);
                return Err(match last_err {
                    Some(e) if is_tls_failure(&e) => e,
                    Some(e) => anyhow!("{problem} 이전 연결 시도 오류: {e:#}"),
                    None => anyhow!(problem),
                });
            }
            Some(done) = tasks.join_next() => match done {
                // 返回时 tasks 被丢掉，其它还在进行的尝试随之取消
                Ok(Ok(won)) => return Ok(won),
                Ok(Err(e)) => {
                    if is_tls_failure(&e) || !last_err.as_ref().is_some_and(is_tls_failure) {
                        last_err = Some(e);
                    }
                    match next.next() {
                        Some(addr) => spawn(&mut tasks, addr),
                        None if tasks.is_empty() => return Err(last_err.unwrap()),
                        None => {}
                    }
                }
                Err(e) => return Err(anyhow!("connection attempt failed: {e}")),
            },
            _ = stagger, if next.len() > 0 => {
                if let Some(addr) = next.next() {
                    spawn(&mut tasks, addr);
                }
            }
        }
    }
}

/// 连上服务器（QUIC + TLS，所有地址一起算）最多等这么久
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);

fn relay_timeout(server: &str, transport: Transport) -> String {
    match transport {
        Transport::Udp => format!(
            "중계 UDP/QUIC 연결 시간 초과 ({server}). UDP 차단 여부는 확인되지 않았습니다. 중계 서버 실행 상태와 해당 UDP 포트의 방화벽·NAT 규칙을 확인하세요."
        ),
        Transport::Tcp443 => format!(
            "중계 TCP/QUIC 연결 시간 초과 ({server}). TCP 443 차단 여부는 확인되지 않았습니다. 중계 서버 실행 상태와 해당 TCP 443 포트의 방화벽·NAT 규칙을 확인하세요."
        ),
    }
}

fn is_tls_failure(error: &anyhow::Error) -> bool {
    let code = match error.downcast_ref::<quinn::ConnectionError>() {
        Some(quinn::ConnectionError::TransportError(error)) => error.code,
        Some(quinn::ConnectionError::ConnectionClosed(error)) => error.error_code,
        _ => return false,
    };
    // QUIC CRYPTO_ERROR range (TLS alerts).
    (0x100..0x200).contains(&u64::from(code))
}

/// 连接服务器并完成 Hello 握手。
///
/// `first`：紧跟着 Hello 发的第一条消息（被控端的 `Register`），不等服务器回答 Hello，省一个往返。
/// 服务器按顺序读；版本不兼容时它回答完就关掉，这条消息也就没人看了。
///
/// 失败时返回的 [`Problem`]：证书指纹不符 → `CertMismatch`，版本不一致 → `Incompatible`，
/// 其它（解析地址、网络、超时……）→ `ServerUnreachable`。
pub async fn connect_signal(
    cfg: &LinkConfig,
    role: Role,
    first: Option<&ClientMsg>,
) -> std::result::Result<Signal, Problem> {
    let transport = match Transport::parse(&cfg.server) {
        Ok(transport) => transport,
        Err(detail) => return Err(Problem::Failed { detail }),
    };
    if transport == Transport::Tcp443 && !cfg.pinned() {
        return Err(Problem::Failed {
            detail: TCP443_PIN_REQUIRED.into(),
        });
    }
    // When the local loopback trial is enabled, validate before resolving addresses or initiating any connection: only UDP is allowed, and the relay address must exactly match
    // the installed numeric IPv4 local relay; TCP and hostnames are always rejected, even after sealing.
    // Local trial hooks live only in the full direct module (not the profile-agent stub).
    #[cfg(all(feature = "test-hooks", not(feature = "profile-agent")))]
    if let Err(error) = crate::direct::local_trial::validate_connect(
        transport.address(&cfg.server),
        transport == Transport::Udp,
    ) {
        return Err(Problem::Failed {
            detail: error.to_string(),
        });
    }
    let mismatch = Arc::new(AtomicBool::new(false));
    handshake(cfg, role, first, mismatch.clone(), transport)
        .await
        .map_err(|e| {
            if mismatch.load(Ordering::Relaxed) {
                warn!("중계 인증서 지문 불일치. 관리자에게 인증서 변경 여부와 새 지문을 확인하세요.");
                Problem::CertMismatch
            } else {
                let e = match e.downcast_ref::<quinn::ConnectionError>() {
                    Some(quinn::ConnectionError::TimedOut) => {
                        e.context(relay_timeout(&cfg.server, transport))
                    }
                    _ if is_tls_failure(&e) => e.context(match transport {
                        Transport::Udp => {
                            "중계 QUIC/TLS 보안 연결 실패. 관리자에게 중계 인증서와 지문, Rete 버전 간 호환성을 확인하세요."
                        }
                        Transport::Tcp443 => {
                            "중계 TCP/QUIC/TLS 보안 연결 실패. 관리자에게 중계 인증서와 지문, Rete 버전 간 호환성을 확인하세요."
                        }
                    }),
                    _ => e,
                };
                Problem::from_error(e, |detail| Problem::ServerUnreachable { detail })
            }
        })
}

async fn handshake(
    cfg: &LinkConfig,
    role: Role,
    first: Option<&ClientMsg>,
    mismatch: Arc<AtomicBool>,
    transport: Transport,
) -> Result<Signal> {
    let expected = cfg.expected().map_err(|_| {
        anyhow!("중계 인증서를 확인할 수 없습니다 (신뢰 저장소 오류). 관리자에게 중계 인증서 설정을 확인하세요.")
    })?;
    let (addrs, sni) = resolve(&cfg.server).await?;
    let (endpoint, punch, conn, fp) = connect_any(
        &cfg.server,
        addrs.clone(),
        sni.clone(),
        expected,
        mismatch,
        transport,
    )
    .await?;
    let (mut send, mut recv) = conn.open_bi().await?;
    let hello = ClientHello::new(role, cfg.name.clone(), cfg.os.clone());
    let mut out = framing::encode(&hello);
    if let Some(m) = first {
        framing::append_msg(&mut out, m);
    }
    send.write_all(&out).await?;
    let mut buf = Vec::new();
    let got = tokio::time::timeout(
        Duration::from_secs(8),
        read_frame(&mut recv, MAX_SIGNAL_MSG, &mut buf),
    )
    .await
    .map_err(|_| {
        let transport = match transport {
            Transport::Udp => "QUIC",
            Transport::Tcp443 => "TCP/QUIC",
        };
        anyhow!(
            "중계 {transport} 연결 후 Rete 응답 시간 초과. 중계 서버 상태와 Rete 버전을 확인하세요."
        )
    })??;
    if !got {
        bail!("the server closed the connection during the handshake");
    }
    let resp: ServerHello =
        framing::decode_known(&buf).context("unexpected answer from the server")?;
    // 对方说的是 Rete 的协议（版本对不上也算）：第一次连接的话，记下它的指纹
    if let (Trust::FirstUse(store), None) = (&cfg.trust, expected) {
        info!(server = %cfg.server, fingerprint = %format_fingerprint(&fp), "first connection to this server, remembering its certificate");
        store.save(&cfg.server, fp);
    }
    if resp.version != SIGNAL_VERSION {
        return Err(Problem::Incompatible {
            server: resp.version,
            client: SIGNAL_VERSION,
        }
        .into());
    }
    // Dedicated TCP 443 relay does no UDP observation of the other address family (no UDP touched).
    if transport == Transport::Udp {
        let family = crate::direct::canonical(conn.remote_address()).is_ipv4();
        let other: Vec<_> = addrs
            .into_iter()
            .map(crate::direct::canonical)
            .filter(|a| a.is_ipv4() != family)
            .take(2)
            .collect();
        if !other.is_empty() && endpoint.local_addr().is_ok_and(|a| a.is_ipv6()) {
            punch.set_observer(Observer {
                other,
                sni,
                fp,
                last: Default::default(),
            });
        }
    }
    Ok(Signal {
        conn,
        send,
        recv,
        file_limit: resp.file_limit,
        endpoint,
        punch,
    })
}

/// 主连接的映射由会话授权给出。仅在协商直连时，复用同一个 endpoint 从中转的另一
/// 地址族再观察一次。即使首次信任，也只接受主连接已验证的那张证书，不使用外部 STUN。
#[derive(Debug)]
pub(crate) struct Observer {
    other: Vec<SocketAddr>,
    sni: String,
    fp: [u8; 32],
    last: tokio::sync::Mutex<Option<(Instant, Option<SocketAddr>)>>,
}

impl Observer {
    pub(crate) async fn mapped(&self, endpoint: &Endpoint) -> Option<SocketAddr> {
        // 同一 socket 上同时开始的会话共用结果；下一轮打洞重新观察。
        let mut last = self.last.lock().await;
        if let Some((t, result)) = *last
            && t.elapsed() < Duration::from_secs(5)
        {
            return result;
        }
        let mut attempts = JoinSet::new();
        let cfg = client_config(Some(self.fp), Arc::new(Seen::default())).ok()?;
        for &addr in &self.other {
            if let Ok(conn) = endpoint.connect_with(cfg.clone(), addr, &self.sni) {
                attempts.spawn(observe(conn, addr.is_ipv4()));
            }
        }
        let result = tokio::time::timeout(Duration::from_millis(900), async {
            while let Some(done) = attempts.join_next().await {
                match done {
                    Ok(Ok(addr)) => return Some(addr),
                    Ok(Err(e)) => tracing::debug!("alternate relay observation failed: {e:#}"),
                    Err(_) => {}
                }
            }
            None
        })
        .await
        .ok()
        .flatten();
        *last = Some((Instant::now(), result));
        result
    }
}

async fn observe(connecting: quinn::Connecting, ipv4: bool) -> Result<SocketAddr> {
    let conn = connecting.await?;
    let (mut tx, mut rx) = conn.open_bi().await?;
    tx.write_all(&framing::encode(&ClientHello::new(
        Role::Observe,
        String::new(),
        String::new(),
    )))
    .await?;
    tx.finish()?;
    let mut buf = Vec::new();
    anyhow::ensure!(
        read_frame(&mut rx, MAX_SIGNAL_MSG, &mut buf).await?,
        "missing observation"
    );
    let hello: ServerHello = framing::decode_known(&buf)?;
    conn.close(0u32.into(), b"observed");
    anyhow::ensure!(hello.version == SIGNAL_VERSION, "incompatible observation");
    let addr = crate::direct::canonical(
        hello
            .observed
            .context("relay does not report observations")?,
    );
    anyhow::ensure!(
        addr.is_ipv4() == ipv4 && addr.port() != 0 && crate::direct::usable_ip(addr.ip()),
        "invalid observation"
    );
    Ok(addr)
}

/// 证书固定校验器：只比较叶子证书的 SHA-256 指纹，但仍然校验 TLS 1.3 握手签名。
/// `pin` 为 `None`（第一次连接）时什么证书都接受，指纹记进 `seen`。
struct PinnedVerifier {
    provider: Arc<CryptoProvider>,
    pin: Option<[u8; 32]>,
    seen: Arc<Seen>,
}

impl std::fmt::Debug for PinnedVerifier {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PinnedVerifier")
            .field("pin", &self.pin.map(|p| format_fingerprint(&p)))
            .finish()
    }
}

impl ServerCertVerifier for PinnedVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let got: [u8; 32] = Sha256::digest(end_entity.as_ref()).into();
        *self.seen.fp.lock().unwrap() = Some(got);
        match self.pin {
            None => Ok(ServerCertVerified::assertion()),
            Some(pin) if got == pin => Ok(ServerCertVerified::assertion()),
            Some(_) => {
                self.seen.mismatch.store(true, Ordering::Relaxed);
                Err(rustls::Error::General(
                    "server certificate fingerprint mismatch".into(),
                ))
            }
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

/// 与服务器的断线重连（被控端、控制端共用）：
///
/// ```ignore
/// let mut reconnect = Reconnect::new(report.clone());
/// loop {
///     reconnect.begin();
///     let result = connect_once(..).await; // 一直运行到断开
///     reconnect.end("host", result).await;
/// }
/// ```
///
/// 带抖动的指数退避（0.5 → 10 秒）；连上后稳定超过 20 秒再断开就从头开始；
/// 版本不一致这类重试也没用的问题每分钟才重试一次。
pub struct Reconnect {
    report: Report,
    delay: Duration,
    started: Instant,
}

impl Reconnect {
    const FIRST: Duration = Duration::from_millis(500);
    const MAX: Duration = Duration::from_secs(10);
    const STABLE: Duration = Duration::from_secs(20);
    const FATAL: Duration = Duration::from_secs(60);

    pub fn new(report: Report) -> Self {
        Self {
            report,
            delay: Self::FIRST,
            started: Instant::now(),
        }
    }

    /// 开始一次连接
    pub fn begin(&mut self) {
        (self.report)(ServerState::Connecting);
        self.started = Instant::now();
    }

    /// 一次连接结束。`Ok` 表示需要立即重连（例如更换控制码）；`Err` 表示掉线：记录原因，等待后返回。
    ///
    /// [`connect_signal`] 的错误本身就是 [`Problem`]；其它（连上之后的）错误算作"连接断开"。
    pub async fn end(&mut self, role: &str, result: Result<()>) {
        let Err(err) = result else {
            self.delay = Self::FIRST;
            return;
        };
        let reason = Problem::from_error(err, |detail| Problem::ServerLost { detail });
        warn!("{role} disconnected from the server: {reason}");
        let wait = if reason.is_fatal() {
            Self::FATAL
        } else {
            if self.started.elapsed() > Self::STABLE {
                self.delay = Self::FIRST;
            }
            let d = self.delay;
            self.delay = (d * 2).min(Self::MAX);
            d + Duration::from_millis(rand::random_range(0..=d.as_millis() as u64 / 4))
        };
        (self.report)(ServerState::Disconnected { reason });
        tokio::time::sleep(wait).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stored_relay_accepts_names_and_ip_literals() {
        for server in [
            "intranet:7383",
            "Relay-2.example.com.:443",
            "중계.한국:7383",
            "réte.example:443",
            "192.0.2.1:443",
            "[2001:db8::1]:443",
            "[fe80::1%en0]:7383",
        ] {
            assert!(valid_stored_relay_address(server), "{server}");
        }
    }

    #[test]
    fn stored_relay_rejects_malformed_hosts() {
        for server in [
            ":443",
            ".relay.example:443",
            "relay..example:443",
            "relay..example.com:443",
            "relay.example..:443",
            "relay.-example:443",
            "relay-.example:443",
            "relay_name:443",
            "relay!name:443",
            "192.0.2.256:443",
            "192.0.2:443",
            "192.0.2.1.5:443",
            "192.0.02.1:443",
        ] {
            assert!(!valid_stored_relay_address(server), "{server}");
        }
    }

    #[test]
    fn stored_relay_limits_label_and_name_lengths_excluding_root_dot() {
        let label = "a".repeat(63);
        let name = format!("{label}.{label}.{label}.{}", "b".repeat(61));
        assert!(valid_stored_relay_address(&format!("{name}:443")));
        assert!(valid_stored_relay_address(&format!("{name}.:443")));
        assert!(!valid_stored_relay_address(&format!("{name}b:443")));
        assert!(!valid_stored_relay_address(&format!("{label}a.example:443")));
    }

    fn local_relay(alpn: &[u8]) -> (Endpoint, [u8; 32]) {
        let local: SocketAddr = "127.0.0.1:0".parse().unwrap();
        let ck = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let fp = Sha256::digest(ck.cert.der()).into();
        let key = rustls::pki_types::PrivatePkcs8KeyDer::from(ck.signing_key.serialize_der());
        let mut tls = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_protocol_versions(&[&rustls::version::TLS13])
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![ck.cert.der().clone()], key.into())
        .unwrap();
        tls.alpn_protocols = vec![alpn.to_vec()];
        let crypto = quinn::crypto::rustls::QuicServerConfig::try_from(tls).unwrap();
        let server =
            Endpoint::server(quinn::ServerConfig::with_crypto(Arc::new(crypto)), local).unwrap();
        (server, fp)
    }

    /// 另一地址族的连接必须复用打洞 socket，并且不因首次信任模式而接受另一张证书。
    #[tokio::test]
    async fn mapping_uses_the_same_udp_port_and_pins_the_primary_certificate() {
        let (server, fp) = local_relay(ALPN);
        let addr = server.local_addr().unwrap();
        let (socket, _, rt) = crate::direct::bind(addr).unwrap();
        let ep = Endpoint::new_with_abstract_socket(Default::default(), None, socket, rt).unwrap();
        let probe = |fp| Observer {
            other: vec![addr],
            sni: "localhost".into(),
            fp,
            last: Default::default(),
        };
        let wrong = probe([0; 32]);
        let reject = async {
            assert!(server.accept().await.unwrap().await.is_err());
        };
        let (got, ()) = tokio::time::timeout(Duration::from_secs(3), async {
            tokio::join!(wrong.mapped(&ep), reject)
        })
        .await
        .unwrap();
        assert!(got.is_none());

        let reply = async {
            let conn = server.accept().await.unwrap().await.unwrap();
            let (mut tx, mut rx) = conn.accept_bi().await.unwrap();
            let hello: ClientHello = crate::wire::read_msg(&mut rx, MAX_SIGNAL_MSG, &mut vec![])
                .await
                .unwrap()
                .unwrap();
            assert_eq!(
                hello,
                ClientHello::new(Role::Observe, String::new(), String::new())
            );
            let mut hello = ServerHello::new(None);
            hello.observed = Some(conn.remote_address());
            crate::wire::write_msg(&mut tx, &hello).await.unwrap();
            tx.finish().unwrap();
            let _ = tx.stopped().await;
        };
        let right = probe(fp);
        let (got, ()) = tokio::time::timeout(Duration::from_secs(3), async {
            tokio::join!(right.mapped(&ep), reply)
        })
        .await
        .unwrap();
        assert_eq!(
            got,
            Some(SocketAddr::new(addr.ip(), ep.local_addr().unwrap().port()))
        );
        assert_eq!(right.mapped(&ep).await, got);
    }

    /// Extension axis: SIGNAL_VERSION / relay generation mismatch is an
    /// explicit rejection on both sides (client reports the server version).
    #[tokio::test]
    async fn signal_version_mismatch_is_rejected_explicitly() {
        let (server, _) = local_relay(ALPN);
        let addr = server.local_addr().unwrap();
        let bad_version = SIGNAL_VERSION + 1;
        let reply = async {
            let conn = server.accept().await.unwrap().await.unwrap();
            let (mut send, mut recv) = conn.accept_bi().await.unwrap();
            let hello: ClientHello = crate::wire::read_msg(&mut recv, MAX_SIGNAL_MSG, &mut vec![])
                .await
                .unwrap()
                .unwrap();
            assert_eq!(hello.version, SIGNAL_VERSION);
            crate::wire::write_msg(
                &mut send,
                &ServerHello {
                    version: bad_version,
                    file_limit: None,
                    observed: None,
                },
            )
            .await
            .unwrap();
            send.finish().unwrap();
            let _ = send.stopped().await;
        };
        let cfg = LinkConfig::new(addr.to_string(), "", "test", "test").unwrap();
        let (client, ()) = tokio::time::timeout(Duration::from_secs(3), async {
            tokio::join!(connect_signal(&cfg, Role::Controller, None), reply)
        })
        .await
        .unwrap();
        let problem = client.err().expect("expected relay version mismatch");
        assert!(matches!(
            problem,
            Problem::Incompatible { server, client: SIGNAL_VERSION }
                if server == bad_version
        ));
        println!(
            "RETE_DIAG version {}",
            serde_json::to_string(&problem).unwrap()
        );
    }

    #[tokio::test]
    async fn relay_trust_store_failure_stops_before_resolving() {
        let cfg = LinkConfig::new("relay\0invalid:7383", "", "", "")
            .unwrap()
            .with_store(Arc::new(FailingTrustStore));
        let problem = connect_signal(&cfg, Role::Controller, None)
            .await
            .err()
            .expect("expected relay trust store failure");
        assert!(matches!(
            problem,
            Problem::ServerUnreachable { detail }
                if detail == "중계 인증서를 확인할 수 없습니다 (신뢰 저장소 오류). 관리자에게 중계 인증서 설정을 확인하세요."
        ));
    }

    struct FailingTrustStore;

    impl TrustStore for FailingTrustStore {
        fn load(&self, _: &str) -> Option<[u8; 32]> {
            panic!("checked load must not fall back to ordinary load");
        }

        fn load_checked(&self, server: &str) -> Result<Option<[u8; 32]>> {
            Err(anyhow!("private store failure while reading {server:?}"))
        }

        fn save(&self, _: &str, _: [u8; 32]) {
            panic!("a failed checked load must not save a fingerprint");
        }
    }

    #[tokio::test]
    async fn relay_dns_failure_has_dns_guidance() {
        // Embedded NUL fails in the system resolver before any DNS packet can be sent.
        let cfg = LinkConfig::new("relay\0invalid:7383", "", "", "").unwrap();
        let problem = connect_signal(&cfg, Role::Controller, None)
            .await
            .err()
            .expect("expected relay DNS failure");
        assert!(matches!(
            &problem,
            Problem::ServerUnreachable { detail } if detail.contains("중계 DNS 조회 실패")
        ));
        println!("RETE_DIAG dns {}", serde_json::to_string(&problem).unwrap());
    }

    #[tokio::test]
    async fn silent_udp_relay_times_out_without_claiming_blocking() {
        let (silent, tcp, addr) = {
            let mut sockets = None;
            for _ in 0..16 {
                let silent = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
                let addr = silent.local_addr().unwrap();
                match tokio::net::TcpListener::bind(addr).await {
                    Ok(tcp) => {
                        sockets = Some((silent, tcp, addr));
                        break;
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::AddrInUse => continue,
                    Err(err) => panic!("failed to bind loopback TCP listener: {err}"),
                }
            }
            sockets.expect("could not reserve a shared TCP/UDP loopback port")
        };
        let probe = tokio::time::timeout(Duration::from_secs(1), async {
            let stream = tokio::net::TcpStream::connect(addr).await.unwrap();
            let (accepted, peer) = tcp.accept().await.unwrap();
            assert_eq!(peer, stream.local_addr().unwrap());
            (stream, accepted)
        })
        .await
        .expect("loopback TCP probe timed out");
        drop(probe);

        let cfg = LinkConfig::new(addr.to_string(), "", "", "").unwrap();
        let problem = tokio::time::timeout(CONNECT_TIMEOUT + Duration::from_secs(3), async {
            tokio::select! {
                biased;
                accepted = tcp.accept() => panic!("unexpected relay TCP connection: {accepted:?}"),
                result = connect_signal(&cfg, Role::Controller, None) => result,
            }
        })
        .await
        .expect("relay connection exceeded the test deadline")
        .err()
        .expect("expected silent relay timeout");
        assert!(matches!(
            &problem,
            Problem::ServerUnreachable { detail }
                if detail.contains("UDP/QUIC 연결 시간 초과")
                    && detail.contains("UDP 차단 여부는 확인되지 않았습니다")
        ));
        // The actual connection attempted QUIC on the configured UDP port.
        let mut packet = [0; 2048];
        let (len, _) = tokio::time::timeout(Duration::from_secs(1), silent.recv_from(&mut packet))
            .await
            .unwrap()
            .unwrap();
        assert!(len > 0);
        assert!(
            tokio::time::timeout(Duration::from_millis(50), tcp.accept())
                .await
                .is_err(),
            "unexpected relay TCP connection after the QUIC attempt"
        );
        println!("RETE_DIAG udp {}", serde_json::to_string(&problem).unwrap());
    }

    #[tokio::test]
    async fn relay_pin_mismatch_preserves_trust_failure() {
        let (server, mut wrong_pin) = local_relay(ALPN);
        wrong_pin[0] ^= 1;
        let cfg = LinkConfig::new(
            server.local_addr().unwrap().to_string(),
            &format_fingerprint(&wrong_pin),
            "",
            "",
        )
        .unwrap();
        let reject = async {
            assert!(server.accept().await.unwrap().await.is_err());
        };
        let (got, ()) = tokio::time::timeout(Duration::from_secs(3), async {
            tokio::join!(connect_signal(&cfg, Role::Controller, None), reject)
        })
        .await
        .unwrap();
        let problem = got.err().expect("expected relay certificate mismatch");
        assert!(matches!(problem, Problem::CertMismatch));
        println!(
            "RETE_DIAG trust {}",
            serde_json::to_string(&problem).unwrap()
        );
    }

    #[tokio::test]
    async fn relay_tls_failure_has_security_guidance() {
        let (server, _) = local_relay(b"unsupported-alpn");
        let cfg = LinkConfig::new(server.local_addr().unwrap().to_string(), "", "", "").unwrap();
        let reject = async {
            assert!(server.accept().await.unwrap().await.is_err());
        };
        let (got, ()) = tokio::time::timeout(Duration::from_secs(3), async {
            tokio::join!(connect_signal(&cfg, Role::Controller, None), reject)
        })
        .await
        .unwrap();
        assert!(matches!(
            got,
            Err(Problem::ServerUnreachable { detail }) if detail.contains("QUIC/TLS 보안 연결 실패")
        ));
    }

    #[tokio::test]
    async fn tcp_443_address_is_rejected_before_resolving() {
        let cfg = LinkConfig::new("tcp://127.0.0.1:443", "", "", "").unwrap();
        assert!(matches!(
            connect_signal(&cfg, Role::Controller, None).await,
            Err(Problem::Failed { detail }) if detail.contains("TCP 443 전용 모드")
        ));
    }

    #[test]
    fn tcp443_address_requires_explicit_scheme_host_and_port_443() {
        for server in [
            "tcp443://relay.example.com:443",
            "tcp443://Relay-2.example.com.:443",
            "tcp443://192.0.2.1:443",
            "tcp443://[2001:db8::1]:443",
            "tcp443://[fe80::1%en0]:443",
        ] {
            assert_eq!(
                Transport::parse(server),
                Ok(Transport::Tcp443),
                "{server}"
            );
            assert_eq!(
                Transport::Tcp443.address(server),
                server.strip_prefix("tcp443://").unwrap()
            );
        }
        for server in [
            "tcp443://",
            "tcp443://:443",
            "tcp443://relay.example.com",
            "tcp443://relay.example.com:80",
            "tcp443://relay.example.com:4430",
            "tcp443://relay.example.com:0443",
            "tcp443://2001:db8::1:443",
            "tcp443://[2001:db8::1]",
            "tcp443://[2001:db8::1]:443:443",
            "tcp443://user@relay.example.com:443",
            "tcp443://relay.example.com:443/path",
            "tcp443://relay.example.com:443?q=1",
            "tcp443://relay.example.com:443#frag",
            "tcp443://relay..example.com:443",
            "tcp443://-relay.example.com:443",
            "TCP443://relay.example.com:443",
        ] {
            let error = Transport::parse(server).expect_err(server);
            assert!(
                error.contains("tcp443://") && error.contains(":443"),
                "{server}: {error}"
            );
        }
    }

    #[test]
    fn udp_remains_default_and_other_schemes_remain_unsupported() {
        let server = "relay.example.com:7383";
        assert_eq!(Transport::parse(server), Ok(Transport::Udp));
        assert_eq!(Transport::Udp.address(server), server);
        for server in [
            "tcp://relay.example.com:443",
            "udp://relay.example.com:7383",
            "quic://relay.example.com:7383",
        ] {
            let error = Transport::parse(server).expect_err(server);
            assert!(error.contains("TCP 443 전용 모드"), "{server}: {error}");
        }
    }

    #[tokio::test]
    async fn tcp443_requires_explicit_pinned_trust_before_resolving_for_both_roles() {
        struct PanicTrust;
        impl TrustStore for PanicTrust {
            fn load(&self, _: &str) -> Option<[u8; 32]> {
                panic!("tcp443 must not use TOFU load");
            }
            fn load_checked(&self, _: &str) -> Result<Option<[u8; 32]>> {
                panic!("tcp443 must not consult a trust store");
            }
            fn save(&self, _: &str, _: [u8; 32]) {
                panic!("tcp443 must not save a TOFU fingerprint");
            }
        }
        for role in [Role::Controller, Role::Host] {
            let cfg = LinkConfig::new("tcp443://relay.invalid:443", "", "", "")
                .unwrap()
                .with_store(Arc::new(PanicTrust));
            let problem = connect_signal(&cfg, role, None)
                .await
                .err()
                .expect("tcp443 without a pin must be rejected");
            assert!(matches!(
                problem,
                Problem::Failed { detail }
                    if detail.contains("Trust::Pinned") && detail.contains("TOFU")
            ));
        }
    }

    #[tokio::test]
    async fn tcp443_rejects_bad_host_before_resolving_for_host_role() {
        let cfg = LinkConfig::new(
            "tcp443://relay..example.com:443",
            &format_fingerprint(&[7; 32]),
            "",
            "",
        )
        .unwrap();
        let problem = connect_signal(&cfg, Role::Host, None)
            .await
            .err()
            .expect("malformed tcp443 address must be rejected");
        assert!(matches!(
            problem,
            Problem::Failed { detail }
                if detail.contains("tcp443://호스트:443") && detail.contains("대괄호")
        ));
    }

    #[tokio::test]
    async fn tcp443_resolve_strips_scheme_and_uses_ip_sni() {
        let (addrs, sni) = resolve("tcp443://127.0.0.1:443").await.unwrap();
        assert_eq!(addrs, vec!["127.0.0.1:443".parse::<SocketAddr>().unwrap()]);
        assert_eq!(sni, "rete");
        let (addrs, sni) = resolve("tcp443://[2001:db8::1]:443").await.unwrap();
        assert_eq!(
            addrs,
            vec!["[2001:db8::1]:443".parse::<SocketAddr>().unwrap()]
        );
        assert_eq!(sni, "rete");
    }

    #[test]
    fn timeout_diagnostics_match_the_selected_transport() {
        let tcp = relay_timeout("tcp443://relay.example.com:443", Transport::Tcp443);
        assert!(tcp.contains("TCP/QUIC 연결 시간 초과"));
        assert!(tcp.contains("TCP 443 차단 여부는 확인되지 않았습니다"));
        assert!(!tcp.contains("UDP"));
        let udp = relay_timeout("relay.example.com:7383", Transport::Udp);
        assert!(udp.contains("UDP/QUIC 연결 시간 초과"));
        assert!(udp.contains("UDP 차단 여부는 확인되지 않았습니다"));
    }

    #[test]
    fn fingerprint() {
        let hex = "3a".repeat(32);
        assert_eq!(parse_fingerprint(&hex).unwrap(), Some([0x3a; 32]));
        // 冒号、空白分隔，大小写都可以
        let colons = ["3A"; 32].join(":");
        assert_eq!(parse_fingerprint(&colons).unwrap(), Some([0x3a; 32]));
        assert_eq!(
            parse_fingerprint(&format!(" {} \n", ["3a"; 32].join(" "))).unwrap(),
            Some([0x3a; 32])
        );
        assert_eq!(parse_fingerprint("").unwrap(), None);
        assert_eq!(parse_fingerprint("  ").unwrap(), None);
        assert!(parse_fingerprint(&"3a".repeat(31)).is_err());
        // 整行日志粘贴进来：报错而不是从里面凑出 64 个"十六进制"字符
        assert!(parse_fingerprint(&format!("fingerprint: {hex}")).is_err());
        assert_eq!(format_fingerprint(&[0x3a; 32]), hex);
    }

    #[test]
    fn addresses_alternate_between_families() {
        let a = |s: &str| s.parse::<SocketAddr>().unwrap();
        let (v6a, v6b, v4a, v4b, v4c) = (
            a("[2001:db8::1]:4433"),
            a("[2001:db8::2]:4433"),
            a("192.0.2.1:4433"),
            a("192.0.2.2:4433"),
            a("192.0.2.3:4433"),
        );
        assert_eq!(
            interleave(vec![v6a, v6b, v4a, v4b, v4c, v4a]),
            [v6a, v4a, v6b, v4b, v4c]
        );
        assert_eq!(interleave(vec![v4a, v6a, v4b]), [v4a, v6a, v4b]);
        assert_eq!(interleave(vec![v4a]), [v4a]);
    }

    #[test]
    fn trust_follows_the_server_address() {
        let store = MemoryTrust::with("a:1", Some([1; 32]));
        assert_eq!(store.load("a:1"), Some([1; 32]));
        assert_eq!(store.load("b:1"), None);
        store.save("b:1", [2; 32]);
        assert_eq!(store.load("a:1"), None);
        assert_eq!(store.load("b:1"), Some([2; 32]));

        let cfg = LinkConfig::new("a:1", "", "n", "o").unwrap();
        assert!(!cfg.pinned());
        assert_eq!(cfg.expected().unwrap(), None);
        let cfg = cfg.with_store(Arc::new(MemoryTrust::with("a:1", Some([3; 32]))));
        assert_eq!(cfg.expected().unwrap(), Some([3; 32]));
        let pinned = LinkConfig::new("a:1", &"ab".repeat(32), "n", "o")
            .unwrap()
            .with_store(Arc::new(FailingTrustStore));
        assert!(pinned.pinned());
        assert_eq!(pinned.expected().unwrap(), Some([0xab; 32]));
    }
}
