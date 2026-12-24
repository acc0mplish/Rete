//! 端到端握手：控制端的第一条消息随发起会话的请求经服务器交给被控端（[`crate::signal::ClientMsg::Connect`] 的 `init`），
//! 之后几条在控制通道上（明文 CBOR）。握手之后，会话每条通道上的每一帧、每个声音数据报都是密文。
//!
//! # 为什么要有这一层
//!
//! QUIC 的 TLS 在中转服务器终止：没有这一层，服务器（或者拿下了服务器的人）能看到画面、声音、键盘输入、剪贴板，
//! 还能往会话里插入键鼠操作。更要紧的是，控制码是服务器生成、用来路由的，**服务器知道所有控制码**，
//! 它自己就能以控制端的身份连上任何被控端。所以端到端这一层要同时做到：
//!
//! * 加密、防篡改（服务器只能转发或者丢掉）；
//! * 控制端确认对面真的是那台被控端（不是服务器冒充的）；
//! * 被控端确认这个控制端得到了授权，凭的东西服务器不知道（控制码、取回控制码的密钥、重连凭证都是服务器签发的，都不行）。
//!
//! # 身份
//!
//! 每台设备（被控端、控制端）有一对长期的 X25519 密钥，就是 Noise 的静态密钥，保存在本机（和控制码的密钥一样加密保存）。
//!
//! * 控制端记下被控端的公钥（"我的设备"，和 SSH 的 known_hosts 一样：第一次连上时记下），之后只认它。
//!   对不上就是硬错误，不会悄悄改成相信新的（可能是中间人，也可能是对方重装了）。要换成新的身份只能**重新配对**
//!   （[`Pattern::Pairing`]，输入对方现在的配对码），不能退回 [`Pattern::First`]：[`HandshakeError::UnknownKey`]
//!   是明文、服务器伪造得出来，要是"信任新的身份"就是不验证地连，服务器随时能让控制端把它自己当成被控端记下来；
//! * 被控端记下配对过的控制端的公钥。没配对过的控制端都要输入配对码（桌面版和手机一样）。
//!   只凭控制码进不来：服务器知道所有控制码，否则它自己就能连上来。
//!
//! # 流程
//!
//! ```text
//! 控制端                                                  被控端
//! HandshakeInit { pattern, pake?, noise: 第 1 条 }  ──▶  （在 Connect / Incoming 里，经信令流）
//!                                ◀──  HandshakeReply { pake?, noise: 第 2 条, verdict? }（控制通道，下同）
//! （First / Pairing）HandshakeFinish { noise: 第 3 条 } ──▶
//!                                ◀──  HandshakeReply { verdict }
//! 加密的 Confirm（控制通道上控制端 → 被控端的第一帧）  ──▶
//! ═══════════════ 之后：每条通道的每一帧都是密文 ═══════════════
//! ```
//!
//! 三种握手（[`Pattern`]）：
//!
//! * [`Pattern::Known`]：控制端记着被控端的公钥。`Noise_IK`，一个往返，和没加密时一样快（断线重连都走这个）；
//!   被控端的密钥不对，被控端解不开第 1 条，回答 [`HandshakeError::UnknownKey`]；
//! * [`Pattern::First`]：第一次连，还不知道被控端的公钥。`Noise_XX`，多半个往返，控制端记下对方的公钥；
//! * [`Pattern::Pairing`]：带着配对码。`Noise_XXpsk3`，PSK 由 SPAKE2 用配对码算出（见下面的"配对"）。
//!
//! 三种模式都是 v10 的一部分，不认识的模式直接拒绝。
//!
//! Noise 的 prologue 是 [`prologue`]：把握手绑定到这条 [`HandshakeInit`]（模式、SPAKE2 消息），服务器改了其中任何一样，
//! 握手都会失败。会话 ID 不在里面：第一条消息在服务器分配会话 ID 之前就发出了，而会话 ID 本来就是服务器定的，
//! 绑上它也挡不住服务器把一次握手挪到另一个会话里（那样它也只是换了个编号转发同一个控制端）。
//!
//! 控制端的介绍（[`ControllerIntro`]，包含会话版本和初始设置）放在最后一条 Noise 消息的负载里，经过加密和认证。
//! 被控端的决定（[`HostVerdict`]）在最后一条 [`HandshakeReply::verdict`] 里，用控制通道的会话密钥加密（计数 0）。
//! 双方要求会话版本精确匹配；中转看不到也不能修改这两个版本字段。
//!
//! # 确认：挡住重放
//!
//! `Noise_IK` 的第 1 条消息没有新鲜性：恶意的中转可以把录下来的旧 [`HandshakeInit`] 原样再发一次，被控端照样解得开、照样回答。重放的一方解不开回答（没有控制端的私钥），数据泄露不了；
//! 可要是被控端这时就认为配对过的控制端进来了，它会显示"谁在连"、提醒本机用户——"谁在连"就被伪造了。
//!
//! 所以控制端收到决定之后，马上在控制通道上发第一帧密文 [`Confirm`]（控制端 → 被控端，计数器 0）。
//! 只有真正做完了这次握手的控制端发得出来（密钥里有被控端这次的临时密钥）。被控端**解开它之后**才显示这个控制端
//! （托盘里的列表、手机的提醒），等不到就结束会话。三种模式都这样做（`Noise_XX` 的第 3 条本来就是新鲜的，统一起来简单）。
//!
//! Platform side effects such as capture and video start only after decoding confirmation (PRD-1 P7): a replayed handshake cannot produce confirmation,
//! replaying a handshake therefore cannot open capture devices, apply privacy, or burn encoding; the cost is one extra round trip before the session starts (+1 RTT budget).
//! Controller input and settings are on the control channel after confirmation and are never executed before it.
//!
//! # 配对
//!
//! 被控端在本机生成 [`crate::PAIRING_DIGITS`] 位数字的配对码，显示给本机用户，**从不发给服务器**
//! （服务器只知道前面的控制码，和 Magic Wormhole 的做法一样）。控制端的用户输入配对码之后：
//!
//! * 双方用 SPAKE2（Ed25519 群）把配对码变成一个 32 字节的强密钥，当作 Noise 的 PSK：
//!   配对码只有几位数字，**不能直接当 PSK**，否则中间人拿到一次握手的记录就能离线把它试出来；
//!   用 SPAKE2 时每次握手只能猜一次；
//! * SPAKE2 的密码是 [`pake_password`]（带上控制码），身份是 [`PAKE_CONTROLLER`] / [`PAKE_HOST`]；
//! * 本机在握手开始时原子地预留一次配对名额，失败次数和在途尝试一起计入预算。配对码不对，
//!   被控端解不开第 3 条，回答 [`HandshakeError::PairingFailed`]；中断或超时也消耗这次尝试。
//!   预算用完之后暂停配对（[`HandshakeError::PairingUnavailable`]），要本机用户换一个配对码才恢复。
//!   解开第 3 条就说明配对码对了、这次握手是新鲜的：这时（发出决定之前）记住对端，换码或清除配对会使旧尝试失效，
//!   所以记住之前要原子地检查代际，失效了回答 [`HandshakeError::PairingUnavailable`]；
//! * 成功之后被控端记下这个控制端的公钥，控制端记下被控端的公钥，以后不用再输配对码。
//!
//! # 安全码
//!
//! 双方都能从握手的哈希算出同一个 6 位数的安全码（[`safety_code`]），显示在界面上。第一次连接（没有配对码）时
//! 两边的人对一下：一样就说明中间没有人。
//!
//! # 之后的每一帧
//!
//! 密钥从 Noise 的结果派生（HKDF-SHA256，salt 是握手的哈希），每条通道、每个方向一把（见 `airhand_link::secure`）。
//! AEAD 是 AES-256-GCM（x86 和 ARMv8 都有硬件 AES，几 MiB 的关键帧也只要零点几毫秒）。加密的单位是**密封单元**：`密文 | 16 字节标签 | u64 LE 计数`（[`SEAL_OVERHEAD`]），
//! nonce 就是后面的计数（这条通道这个方向从 0 开始递增）。计数写在线上，每个单元自己就能解开：
//!
//! * 流上一帧是 `u32 LE 长度 | 密封单元`；数据报是 `会话 ID | 密封单元`（会话 ID 给服务器转发用）；
//! * 控制、大块通道的计数必须一个接一个：丢掉、重排、重放、从别的通道搬过来的消息都解不开（中转删不掉一个"松开按键"）；
//! * 画面、声音只要求没收过（128 个计数的滑动窗口挡掉重放）：声音数据报本来就会丢、会乱序；画面在两条路之间换路时
//!   接收端按计数排好，以后画面也可以分成几条流、丢掉过时的帧，不用再改加密格式。
//!
//! 计数放在最后而不是最前面：收到一帧之后原地解密、截掉尾巴，媒体包照样从缓冲区开头原样交给界面，不用挪动几 MiB 的数据。

use minicbor::{Decode, Encode};

use crate::cbor::open_enum;
use crate::session::QualitySettings;

/// AEAD 认证标签的长度
pub const TAG_LEN: usize = 16;
/// 密封单元末尾的计数（nonce）的长度
pub const NONCE_LEN: usize = 8;
/// 密封单元比明文多出来的：标签 + 计数（见模块说明的"之后的每一帧"）
pub const SEAL_OVERHEAD: usize = TAG_LEN + NONCE_LEN;
/// 公钥（X25519）
pub type PublicKey = [u8; 32];
/// 握手的每条消息（包括 [`crate::signal::ClientMsg::Connect::init`]）最多这么大
pub const MAX_MSG: usize = 16 * 1024;

/// 三种 Noise 握手的名字
pub const NOISE_KNOWN: &str = "Noise_IK_25519_ChaChaPoly_BLAKE2s";
pub const NOISE_FIRST: &str = "Noise_XX_25519_ChaChaPoly_BLAKE2s";
pub const NOISE_PAIRING: &str = "Noise_XXpsk3_25519_ChaChaPoly_BLAKE2s";

/// SPAKE2 里的两个身份
pub const PAKE_CONTROLLER: &[u8] = b"airhand controller";
pub const PAKE_HOST: &[u8] = b"airhand host";

open_enum! {
    /// 握手的认证模式（见模块说明）。
    pub enum Pattern {
        /// 控制端记着被控端的公钥：`Noise_IK`
        Known = 0 => "known",
        /// 第一次连：`Noise_XX`
        First = 1 => "first",
        /// 带着配对码：SPAKE2 + `Noise_XXpsk3`
        Pairing = 2 => "pairing",
    }
}

impl Pattern {
    /// Noise 的协议名；不认识的模式没有
    pub fn noise(self) -> Option<&'static str> {
        match self {
            Pattern::Known => Some(NOISE_KNOWN),
            Pattern::First => Some(NOISE_FIRST),
            Pattern::Pairing => Some(NOISE_PAIRING),
            Pattern::Unknown(_) => None,
        }
    }
}

/// 控制端 → 被控端：握手的第一条消息（经服务器转交，见模块说明）。
#[derive(Encode, Decode, Debug, Clone)]
#[cbor(map)]
pub struct HandshakeInit {
    /// 握手的模式。被控端不认识（[`Pattern::Unknown`]）就回答 [`HandshakeError::Unsupported`]
    #[n(0)]
    pub pattern: Pattern,
    /// SPAKE2 的第一条消息（配对时）
    #[cbor(n(1), with = "minicbor::bytes")]
    pub pake: Option<Vec<u8>>,
    /// Noise 的第 1 条消息
    #[cbor(n(2), with = "minicbor::bytes")]
    pub noise: Vec<u8>,
}

/// 被控端 → 控制端（握手期间的每一条）
#[derive(Encode, Decode, Debug, Clone, Default)]
#[cbor(map)]
pub struct HandshakeReply {
    /// 握手失败的原因（明文：这时还没有共同的密钥，服务器也能伪造它，所以只用来提示，不改变任何信任）
    #[n(0)]
    pub error: Option<HandshakeError>,
    /// SPAKE2 的第二条消息（配对时）
    #[cbor(n(1), with = "minicbor::bytes")]
    pub pake: Option<Vec<u8>>,
    /// Noise 的第 2 条消息
    #[cbor(n(2), with = "minicbor::bytes")]
    pub noise: Option<Vec<u8>>,
    /// 加密的 [`HostVerdict`]：控制通道上被控端 → 控制端的第一个密封单元（计数 0，不带长度前缀）
    #[cbor(n(3), with = "minicbor::bytes")]
    pub verdict: Option<Vec<u8>>,
}

/// 控制端 → 被控端：Noise 的第 3 条消息（[`Pattern::First`] / [`Pattern::Pairing`]）
#[derive(Encode, Decode, Debug, Clone)]
pub struct HandshakeFinish {
    #[cbor(n(0), with = "minicbor::bytes")]
    pub noise: Vec<u8>,
}

open_enum! {
    /// 握手失败（明文，见 [`HandshakeReply::error`]）
    pub enum HandshakeError {
        /// 不认识的握手模式
        Unsupported = 0 => "unsupported",
        /// 被控端解不开：控制端记着的被控端公钥不对（对方重装过、换了身份，或者有人在中间冒充）
        UnknownKey = 1 => "unknownKey",
        /// 配对码不对
        PairingFailed = 2 => "pairingFailed",
        /// 被控端现在不接受配对（没有配对码，或者输错太多次、暂停了）
        PairingUnavailable = 3 => "pairingUnavailable",
        /// 消息格式不对
        Malformed = 4 => "malformed",
    }
}

/// 控制端的介绍，在控制端最后一条 Noise 消息的负载里（加密、认证过）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControllerIntro {
    pub version: u16,
    /// 控制端的名称（空字符串表示不知道）和系统
    pub name: String,
    pub os: String,
    /// 开始时的画质：被控端一开始就按它建编码器（之后的变化是 `ControllerMsg::Settings`）
    pub settings: QualitySettings,
    /// 开始时要不要声音（之后的变化是 `ControllerMsg::Audio`）
    pub audio: bool,
    /// 开始时看哪几个显示器；空的是只看主显示器。
    pub view: Vec<crate::session::StreamView>,
    /// Initial privacy curtain (later changes use `ControllerMsg::Privacy`):
    /// sent on reconnect so the host screen is not exposed between reconnects.
    /// SESSION 2 always encodes it explicitly, including `false`.
    pub privacy: bool,
    /// 会话种类在握手时确定。应用会话在选定窗口之前不发画面，也不能切到桌面。
    pub mode: SessionMode,
    /// 只在建立会话时商定。省略仍按时延自动选路。
    pub route: Option<RoutePolicy>,
    /// 独立扩展屏相对本机桌面的位置。单独追加，旧被控端仍能读原来的 [4, 宽, 高]。
    pub extension_position: Option<ExtensionPosition>,
    /// SESSION 2 appended range `[min, max]`; always null-padded when absent.
    pub session_range: Option<[u16; 2]>,
    /// SESSION 2 appended opaque capability advertisement bytes; always null-padded when absent.
    pub capabilities: Option<Vec<u8>>,
}

impl ControllerIntro {
    /// Fixed SESSION 2 array length (PRD-2 section 8 append encoding freeze).
    pub const WIRE_LEN: u64 = 12;
}

impl<C> Encode<C> for ControllerIntro {
    fn encode<W: minicbor::encode::Write>(
        &self,
        e: &mut minicbor::Encoder<W>,
        ctx: &mut C,
    ) -> Result<(), minicbor::encode::Error<W::Error>> {
        e.array(Self::WIRE_LEN)?;
        e.u16(self.version)?;
        e.str(&self.name)?;
        e.str(&self.os)?;
        Encode::encode(&self.settings, e, ctx)?;
        e.bool(self.audio)?;
        Encode::encode(&self.view, e, ctx)?;
        // skip_if is released for SESSION 2 senders: defaults occupy fixed positions.
        e.bool(self.privacy)?;
        Encode::encode(&self.mode, e, ctx)?;
        Encode::encode(&self.route, e, ctx)?;
        Encode::encode(&self.extension_position, e, ctx)?;
        Encode::encode(&self.session_range, e, ctx)?;
        match &self.capabilities {
            Some(bytes) => {
                e.bytes(bytes)?;
            }
            None => {
                e.null()?;
            }
        }
        Ok(())
    }
}

impl<'b, C> Decode<'b, C> for ControllerIntro {
    fn decode(d: &mut minicbor::Decoder<'b>, ctx: &mut C) -> Result<Self, minicbor::decode::Error> {
        let start = d.position();
        let len = d.array()?;
        let mut version = None;
        let mut name = None;
        let mut os = None;
        let mut settings = None;
        let mut audio = None;
        let mut view = None;
        let mut privacy = Some(false);
        let mut mode = Some(SessionMode::Desktop);
        let mut route = None;
        let mut extension_position = None;
        let mut session_range = None;
        let mut capabilities = None;
        let mut i = 0u64;
        loop {
            if let Some(n) = len {
                if i >= n {
                    break;
                }
            } else if d.datatype()? == minicbor::data::Type::Break {
                d.skip()?;
                break;
            }
            match i {
                0 => version = Some(d.u16()?),
                1 => name = Some(d.str()?.to_owned()),
                2 => os = Some(d.str()?.to_owned()),
                3 => settings = Some(Decode::decode(d, ctx)?),
                4 => audio = Some(d.bool()?),
                5 => view = Some(Decode::decode(d, ctx)?),
                6 => privacy = Some(d.bool()?),
                7 => mode = Some(Decode::decode(d, ctx)?),
                8 => route = Decode::decode(d, ctx)?,
                9 => extension_position = Decode::decode(d, ctx)?,
                10 => session_range = Decode::decode(d, ctx)?,
                11 => capabilities = decode_optional_bytes(d)?,
                _ => d.skip()?,
            }
            i += 1;
        }
        let missing = |idx| minicbor::decode::Error::missing_value(idx).at(start);
        Ok(ControllerIntro {
            version: version.ok_or_else(|| missing(0))?,
            name: name.ok_or_else(|| missing(1))?,
            os: os.ok_or_else(|| missing(2))?,
            settings: settings.ok_or_else(|| missing(3))?,
            audio: audio.ok_or_else(|| missing(4))?,
            view: view.ok_or_else(|| missing(5))?,
            privacy: privacy.unwrap_or(false),
            mode: mode.unwrap_or(SessionMode::Desktop),
            route,
            extension_position,
            session_range,
            capabilities,
        })
    }
}

pub(crate) fn decode_optional_bytes(
    d: &mut minicbor::Decoder<'_>,
) -> Result<Option<Vec<u8>>, minicbor::decode::Error> {
    if d.datatype()? == minicbor::data::Type::Null {
        d.skip()?;
        Ok(None)
    } else {
        Ok(Some(d.bytes()?.to_vec()))
    }
}

#[derive(
    Debug, Default, Clone, Copy, PartialEq, Eq, Encode, Decode, serde::Serialize, serde::Deserialize,
)]
#[cbor(index_only)]
#[serde(rename_all = "camelCase")]
pub enum RoutePolicy {
    #[default]
    #[n(0)]
    Auto,
    #[n(1)]
    PreferDirect,
    #[n(2)]
    RelayOnly,
}

#[derive(
    Debug, Default, Clone, Copy, PartialEq, Eq, Encode, Decode, serde::Serialize, serde::Deserialize,
)]
#[cbor(index_only)]
#[serde(rename_all = "camelCase")]
pub enum ExtensionPosition {
    #[default]
    #[n(0)]
    Right,
    #[n(1)]
    Left,
    #[n(2)]
    Above,
    #[n(3)]
    Below,
}

/// 扩展屏的实际像素数，与视频编码的短边上限无关。允许竖屏，最多一块 8K 屏。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
pub struct ExtensionResolution {
    pub width: u32,
    pub height: u32,
}

impl ExtensionResolution {
    pub fn valid(self) -> bool {
        (320..=8192).contains(&self.width)
            && (320..=8192).contains(&self.height)
            && self.width * self.height <= 8192 * 4320
    }
}

/// 一次只允许一个明确的设备操作，不接受命令行或额外参数。不认识的操作必须拒绝。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Encode, Decode, serde::Deserialize)]
#[cbor(index_only)]
#[serde(rename_all = "camelCase")]
pub enum DeviceAction {
    #[n(0)]
    LockScreen,
    #[n(1)]
    Restart,
    #[n(2)]
    Shutdown,
    /// 在 Android 上显示系统电源菜单，不等于关机。
    #[n(3)]
    PowerMenu,
}

/// 第 7 项原来是终端开关。保留桌面（省略）、终端（true）的编码，应用和仅观看用整数，扩展屏用 [4, 宽, 高]，设备操作用 [5, 操作]：
/// 不认识新模式的被控端必须解码失败，不能退回普通的桌面控制。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum SessionMode {
    #[default]
    Desktop,
    Terminal,
    Application,
    /// 只看桌面、听声音。会话中不能切换为控制模式。
    ViewOnly,
    /// 只传独立扩展屏，不在启动中或失败后回退到主屏。
    Extension(ExtensionResolution),
    /// 仅限已配对的双方，解开本次握手的 Confirm 后执行一次，返回结果就结束。
    DeviceAction(DeviceAction),
    /// Standalone module session without a desktop session (SESSION 2 append, wire value 6).
    ModuleStandalone,
}

impl<C> Encode<C> for SessionMode {
    fn encode<W: minicbor::encode::Write>(
        &self,
        e: &mut minicbor::Encoder<W>,
        _: &mut C,
    ) -> Result<(), minicbor::encode::Error<W::Error>> {
        match self {
            Self::Desktop => e.bool(false)?,
            Self::Terminal => e.bool(true)?,
            Self::Application => e.u8(2)?,
            Self::ViewOnly => e.u8(3)?,
            Self::Extension(size) => e.array(3)?.u8(4)?.u32(size.width)?.u32(size.height)?,
            Self::DeviceAction(action) => e.array(2)?.u8(5)?.encode(action)?,
            Self::ModuleStandalone => e.u8(6)?,
        };
        Ok(())
    }
}

impl<'b, C> Decode<'b, C> for SessionMode {
    fn decode(d: &mut minicbor::Decoder<'b>, _: &mut C) -> Result<Self, minicbor::decode::Error> {
        if d.datatype()? == minicbor::data::Type::Bool {
            return Ok(if d.bool()? {
                Self::Terminal
            } else {
                Self::Desktop
            });
        }
        if d.datatype()? == minicbor::data::Type::Array {
            return match (d.array()?, d.u8()?) {
                (Some(3), 4) => Ok(Self::Extension(ExtensionResolution {
                    width: d.u32()?,
                    height: d.u32()?,
                })),
                (Some(2), 5) => Ok(Self::DeviceAction(d.decode()?)),
                _ => Err(minicbor::decode::Error::message("unknown session mode")),
            };
        }
        match d.u8()? {
            2 => Ok(Self::Application),
            3 => Ok(Self::ViewOnly),
            6 => Ok(Self::ModuleStandalone),
            _ => Err(minicbor::decode::Error::message("unknown session mode")),
        }
    }
}

/// 被控端的决定（加密，见 [`HandshakeReply::verdict`]）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostVerdict {
    /// 被控端的会话版本。
    pub version: u16,
    /// `None` 表示接受；拒绝时给出原因。
    pub refused: Option<Refusal>,
    /// SESSION 2 appended selected session version; null when absent or refused.
    pub selected_session_version: Option<u16>,
    /// SESSION 2 appended opaque capability advertisement bytes; null when absent or refused.
    pub capabilities: Option<Vec<u8>>,
}

impl HostVerdict {
    /// Fixed SESSION 2 array length (PRD-2 section 8 append encoding freeze).
    pub const WIRE_LEN: u64 = 4;
}

impl<C> Encode<C> for HostVerdict {
    fn encode<W: minicbor::encode::Write>(
        &self,
        e: &mut minicbor::Encoder<W>,
        ctx: &mut C,
    ) -> Result<(), minicbor::encode::Error<W::Error>> {
        e.array(Self::WIRE_LEN)?;
        e.u16(self.version)?;
        Encode::encode(&self.refused, e, ctx)?;
        if self.refused.is_some() {
            // A refusal never advertises a selected version or capabilities.
            e.null()?;
            e.null()?;
        } else {
            Encode::encode(&self.selected_session_version, e, ctx)?;
            match &self.capabilities {
                Some(bytes) => {
                    e.bytes(bytes)?;
                }
                None => {
                    e.null()?;
                }
            }
        }
        Ok(())
    }
}

impl<'b, C> Decode<'b, C> for HostVerdict {
    fn decode(d: &mut minicbor::Decoder<'b>, ctx: &mut C) -> Result<Self, minicbor::decode::Error> {
        let start = d.position();
        let len = d.array()?;
        let mut version = None;
        let mut refused: Option<Refusal> = None;
        let mut selected_session_version = None;
        let mut capabilities = None;
        let mut i = 0u64;
        loop {
            if let Some(n) = len {
                if i >= n {
                    break;
                }
            } else if d.datatype()? == minicbor::data::Type::Break {
                d.skip()?;
                break;
            }
            match i {
                0 => version = Some(d.u16()?),
                1 => refused = Decode::decode(d, ctx)?,
                2 => {
                    if refused.is_some() {
                        d.skip()?;
                    } else {
                        selected_session_version = Decode::decode(d, ctx)?;
                    }
                }
                3 => {
                    if refused.is_some() {
                        d.skip()?;
                    } else {
                        capabilities = decode_optional_bytes(d)?;
                    }
                }
                _ => d.skip()?,
            }
            i += 1;
        }
        if refused.is_some() {
            // A refused verdict ignores any selected version or capabilities on the wire.
            selected_session_version = None;
            capabilities = None;
        }
        Ok(HostVerdict {
            version: version.ok_or_else(|| minicbor::decode::Error::missing_value(0).at(start))?,
            refused,
            selected_session_version,
            capabilities,
        })
    }
}

open_enum! {
    /// 被控端为什么拒绝
    pub enum Refusal {
        /// 没有双方都能说的会话版本
        Incompatible = 0 => "incompatible",
        /// 这个控制端没配对过，被控端要求配对码
        PairingRequired = 1 => "pairingRequired",
        /// 要的是终端会话，被控端不提供终端：平台不支持，或者本机用户没有允许
        TerminalUnavailable = 2 => "terminalUnavailable",
        ApplicationUnavailable = 3 => "applicationUnavailable",
        ExtensionUnavailable = 4 => "extensionUnavailable",
        /// Standalone module session requested but no declared module is available
        ModuleStandaloneUnavailable = 5 => "moduleStandaloneUnavailable",
    }
}

/// 控制端的确认：控制通道上控制端 → 被控端的第一帧密文（计数 0），收到决定之后马上发。
/// 被控端解开它才显示这个控制端（见模块说明的"确认"）。以后可以加字段
#[derive(Encode, Decode, Debug, Clone, Default, PartialEq, Eq)]
#[cbor(map)]
pub struct Confirm {}

/// Noise 的 prologue：把握手绑定到这条 [`HandshakeInit`]（除了 Noise 消息本身）
pub fn prologue(init: &HandshakeInit) -> Vec<u8> {
    let mut p = b"airhand e2e 9".to_vec();
    p.extend_from_slice(&init.pattern.code().to_le_bytes());
    if let Some(pake) = &init.pake {
        p.extend_from_slice(&(pake.len() as u32).to_le_bytes());
        p.extend_from_slice(pake);
    }
    p
}

/// SPAKE2 的密码：配对码，加上控制码（同一个配对码在别的控制码上算出来的不一样）
pub fn pake_password(code: u32, pairing: &str) -> Vec<u8> {
    let mut p = b"airhand pairing 9".to_vec();
    p.extend_from_slice(&code.to_le_bytes());
    p.extend_from_slice(pairing.as_bytes());
    p
}

/// 安全码：从两端一样的一段随机字节（`airhand_link` 从握手的哈希派生）取 6 位数，写成 `123-456`
pub fn safety_code(seed: &[u8; 32]) -> String {
    let n = u64::from_le_bytes(seed[..8].try_into().unwrap()) % 1_000_000;
    format!("{:03}-{:03}", n / 1000, n % 1000)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prologue_binds_everything_but_the_noise_message() {
        let init = HandshakeInit {
            pattern: Pattern::Pairing,
            pake: Some(vec![1, 2, 3]),
            noise: vec![9; 32],
        };
        let p = prologue(&init);
        let other_noise = HandshakeInit {
            noise: vec![8; 32],
            ..init.clone()
        };
        assert_eq!(prologue(&other_noise), p);
        let other_pake = HandshakeInit {
            pake: Some(vec![1, 2, 4]),
            ..init.clone()
        };
        assert_ne!(prologue(&other_pake), p);
        let other_pattern = HandshakeInit {
            pattern: Pattern::First,
            pake: None,
            ..init
        };
        assert_ne!(prologue(&other_pattern), p);
        let no_pake = HandshakeInit {
            pake: None,
            ..other_pattern.clone()
        };
        assert_eq!(prologue(&no_pake), prologue(&other_pattern));
    }

    #[test]
    fn safety_codes_look_right() {
        let c = safety_code(&[0xab; 32]);
        assert_eq!(c.len(), 7);
        assert_eq!(&c[3..4], "-");
        assert_ne!(safety_code(&[1; 32]), safety_code(&[2; 32]));
        assert_eq!(safety_code(&[0; 32]), "000-000");
    }

    /// 以后的模式、拒绝原因、握手错误：解得出来，留着原值
    #[test]
    fn unknown_patterns_and_refusals_keep_their_values() {
        let mut e = minicbor::Encoder::new(Vec::new());
        e.map(3).unwrap();
        e.u32(0).unwrap().u32(9).unwrap();
        e.u32(1).unwrap().null().unwrap();
        e.u32(2).unwrap().bytes(&[1]).unwrap();
        let init: HandshakeInit = minicbor::decode(&e.into_writer()).unwrap();
        assert_eq!(init.pattern, Pattern::Unknown(9));
        assert_eq!(init.pattern.noise(), None);

        let v: HostVerdict = minicbor::decode(&[0x82, 3, 0x18, 50]).unwrap();
        assert_eq!((v.version, v.refused), (3, Some(Refusal::Unknown(50))));
    }
}
