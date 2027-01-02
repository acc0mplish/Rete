//! 被控端的一个会话：协议层的事都在这里（[`serve`]），各平台只实现 [`Platform`]（采集、编码、注入输入）。
//!
//! 桌面版和 Android 以前各写一份会话循环，Pong、失联检测、踢人时发 Bye、画质设置各有一份，
//! 慢慢就会不一样。现在它们只在这里：
//!
//! ```text
//! End-to-end handshake (paired or correct pairing code) -> controller confirmed -> start: Hello, video... -> confirmed: show it
//! ```
//!
//! * No platform-side work before handshake confirmation (P7): call [`Platform::start`] (send Hello,
//!   start capture, setup, audio) and [`Platform::confirmed`] (show it, apply privacy, etc.); [`CONFIRM_TIMEOUT`] ends the session without confirmation
//!   (see "confirmation" in `rete_proto::handshake`);
//! * 一直回应 Ping，[`PEER_TIMEOUT`] 收不到控制端的任何消息算失联。Ping 和画面确认（控制数据报）在读任务里
//!   就处理了（确认交给 [`Platform::acks`]），不等这里：这里可能正等着平台重建编码管线（见 [`super::HostStreams`]）；
//! * 本机用户断开所有控制端（[`Incoming::kick`]）时发 [`HostMsg::Bye`]，然后结束；
//! * 控制端的请求在会话的读任务里就换成了 [`Request`]（见 [`super::HostStreams`]）交给平台：画质设置做过范围校验，
//!   过时的输入已经换成了"释放所有按键"，对方版本新增的输入事件已经去掉了；
//! * 控制端麦克风的声音包和画面确认一样在读任务里就交给平台（[`Platform::mic`]），放不放进虚拟麦克风由平台决定
//!   （控制端打开了麦克风、[`Request::Mic`]，才放；会话开始之前的请求不会到平台）；
//! * 终端会话（`rete_proto::terminal`）的终端也在这里管（[`super::terminal`]），平台只给开伪终端的办法
//!   （[`Platform::terminals`]）。终端会话和桌面会话的平台部分很不一样，可以是两个类型（[`Either`]）。
//!
//! 协议加了新的控制端消息，读任务里的 `match` 编译不过：在那里决定它是什么 [`Request`]（或者协议层自己处理），
//! 各平台跟着实现，不会一边做了、一边忘了。

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Result, bail};
use bytes::Bytes;
use rete_module::assembly::{ModuleModeDecision, SessionAdmission};
use rete_module::decision::{Decision, SnapshotExceptionKind};
use rete_module::reason::ReasonCode;
use rete_proto::handshake::{DeviceAction, SessionMode};
use rete_proto::session::{
    ByeReason, DeviceActionStatus, HostMsg, InputEvent, ModuleRefusal, QualitySettings, StreamView,
};
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;
use tracing::{info, warn};

use super::queue::Outbox;
use super::streams::{Admitted, ControllerReceiver, HostStreams, Writer};
use crate::peripheral::PeripheralOccupancy;
#[cfg(not(feature = "test-no-terminal"))]
use super::terminal::{SessionTerms, TermHost};
use crate::enforcement::{
    AuditFailClosedAction, EnforcementHub, EnforcementSignal, ExclusiveLease,
    ExclusiveModuleArbiter, ModuleKey, SessionModeEnforcer, SnapshotSupervisor,
    SubsessionTermination, is_gamepad_event, mode_support, module_extension_id,
    peer_device_from_public_key, unix_now,
};
#[cfg(not(feature = "test-no-terminal"))]
use rete_proto::terminal::TermRequest;

/// 画面确认交给谁（[`Platform::acks`]）：桌面版是每一路画面的 [`crate::flow::Flow`]（[`Flows`]），Android 是画面分发。
/// 在读任务里调用：要快，不能等什么。`stream` 是第几路画面（见 `rete_proto::session` 的"多屏"），
/// 控制端给的，没检查过（不小于 `rete_proto::MAX_STREAMS` 的已经去掉了）
pub trait Acks: Send + Sync + 'static {
    /// 控制端收到了第 `stream` 路的第 `seq` 帧（累积确认）；`arrived` 见 `ControllerDatagram::Ack`
    fn ack(&self, stream: u8, seq: u32, arrived: u64);

    /// 画面换了一条路（中转 ⇄ 直连，见 [`crate::direct`]）：时延的基准要从头量（每一路都是）。
    /// `lost`：旧路（直连）断了，在途的帧不会确认了，不要再等它们（会话随即要关键帧）
    fn path_changed(&self, lost: bool) {
        let _ = lost;
    }

    /// 控制端等不到第 `stream` 路的帧了（`ControllerDatagram::Lost`，见 `rete_proto::session` 的"帧流"）：
    /// 它交给解码器的最后一帧是 `decoded`。返回 `true`：这一路这之后在途的帧作废了（下一帧从控制端有的帧恢复），
    /// 它们的帧流放弃掉；`false`：什么也不做（恢复帧已经在路上了；恢复只能编关键帧、等不到的帧还会重传、
    /// 这是同一处的第一次报告，见 `crate::refs` 的"只能编关键帧时"；默认：这个平台不恢复，控制端等久了会要关键帧）。
    fn lost(&self, stream: u8, decoded: u32) -> bool {
        let _ = (stream, decoded);
        false
    }

    /// 控制端定时上报每路收完和停顿的帧数。
    fn feedback(&self, stream: u8, fb: rete_proto::session::VideoReport) {
        let _ = (stream, fb);
    }
}

/// 每一路画面一个在途控制和码率（[`crate::flow::Flow`]，桌面版的 [`Acks`]）：一共 `rete_proto::MAX_STREAMS` 个，
/// 会话一开始就建好（确认在读任务里就交给它们）。一路换了显示器（重建编码管线）时接着用它的码率估计
pub struct Flows(Vec<Arc<crate::flow::Flow>>);

impl Default for Flows {
    fn default() -> Self {
        Self(
            (0..rete_proto::MAX_STREAMS)
                .map(|_| Arc::default())
                .collect(),
        )
    }
}

impl Flows {
    /// 第 `stream` 路的（不小于 `MAX_STREAMS` 的没有）
    pub fn get(&self, stream: u8) -> Option<&Arc<crate::flow::Flow>> {
        self.0.get(stream as usize)
    }

    /// 每一路的
    pub fn iter(&self) -> impl Iterator<Item = &Arc<crate::flow::Flow>> {
        self.0.iter()
    }
}

impl Acks for Flows {
    fn ack(&self, stream: u8, seq: u32, arrived: u64) {
        if let Some(f) = self.get(stream) {
            f.ack(seq, Some(arrived));
        }
    }

    fn path_changed(&self, lost: bool) {
        for f in self.iter() {
            f.path_changed(lost);
        }
    }

    fn lost(&self, stream: u8, decoded: u32) -> bool {
        self.get(stream).is_some_and(|f| f.lost(decoded))
    }

    fn feedback(&self, stream: u8, fb: rete_proto::session::VideoReport) {
        if let Some(f) = self.get(stream) {
            f.feedback(fb);
        }
    }
}

/// 控制端麦克风的声音交给谁（[`Platform::mic`]，见 `rete_proto::session` 的"麦克风"）。在读任务里调用：要快，不能等什么
pub trait MicSink: Send + Sync + 'static {
    /// 一个声音包（`rete_proto::media` 格式：头 + Opus 包）。数据报里的副本已经去掉了、丢了的补上了，
    /// 按采集先后一个一个来（见 `crate::audio`）
    fn packet(&self, packet: Vec<u8>);
}

use super::{Admission, Gate, Incoming};

/// 控制端每秒都会发 Ping，这么久没有任何消息说明对方已失联
pub const PEER_TIMEOUT: Duration = Duration::from_secs(30);
/// 这么久等不到控制端的确认（见 `rete_proto::handshake` 的"确认"）就结束会话
pub const CONFIRM_TIMEOUT: Duration = crate::secure::STEP_TIMEOUT;
/// 多久检查一次是不是失联了
const WATCHDOG: Duration = Duration::from_secs(5);

/// Deterministic per-module request_ids for host-issued file transfer policy
/// notices. Shared with crates/rete-link/src/controller/session.rs: bytes
/// 0..15 are `0x46`, the final byte selects the module (0x01 files.manager,
/// 0x02 clipboard.files).
const fn file_transfer_request_id_with_suffix(suffix: u8) -> [u8; 16] {
    let mut id = [0x46; 16];
    id[15] = suffix;
    id
}

const FILES_MANAGER_REQUEST_ID: [u8; 16] = file_transfer_request_id_with_suffix(0x01);
const CLIPBOARD_FILES_REQUEST_ID: [u8; 16] = file_transfer_request_id_with_suffix(0x02);

fn file_transfer_request_id(module: &str) -> Option<[u8; 16]> {
    match module {
        "files.manager" => Some(FILES_MANAGER_REQUEST_ID),
        "clipboard.files" => Some(CLIPBOARD_FILES_REQUEST_ID),
        _ => None,
    }
}

/// 控制端要被控端做的事（会话开始之后才有，见模块说明）
#[derive(Debug, Clone, PartialEq)]
pub enum Request {
    /// 一批输入（不会是空的）。过时的已经换成了 [`InputEvent::ReleaseAll`]，不认识的事件已经去掉了
    Input(Vec<InputEvent>),
    /// 画质设置变了（做过范围校验）
    Settings(QualitySettings),
    /// 要关键帧。控制端要的（例如解码器重置了）是 `Some((第几路, 它收到的这一路的最后一帧的序号))`：在那之后
    /// 发过关键帧就不用再编了（见 `rete_proto::session` 的"关键帧"；第几路没检查过）；`None`：被控端自己要的
    /// （直连断了，断在上面的帧接收端等不到了），每一路都要编
    Keyframe(Option<(u8, u32)>),
    /// 看哪几个显示器：第 `i` 项是第 `i` 路画面（见 `rete_proto::session` 的"多屏"）。显示器的序号、有几项都没检查过
    /// （[`resolve_view`]）。只看一个显示器（`ControllerMsg::SelectDisplay`）也是它
    View(Vec<StreamView>),
    /// 应用会话：选择窗口，或返回窗口列表。
    Application(Option<u32>),
    /// 只允许应用会话调整已选窗口的可见尺寸。
    ResizeApplication {
        id: u32,
        size: [u32; 2],
    },
    /// 控制端复制了文本（不会超过 [`rete_proto::session::MAX_CLIPBOARD_TEXT`]）
    Clipboard(String),
    /// Text chat frames in desktop sessions (SESSION 2 ModuleControl envelope, extension 1012; handled by the platform; forwarded only when RETE_SESSION_CHAT=1)
    SessionChat(rete_proto::envelope::EnvelopeHeader),
    /// Host power request (SESSION 2 ModuleBulk envelope with a power payload; handled by the platform)
    HostPower(rete_proto::envelope::EnvelopeHeader),
    /// 控制端复制了文件（见 [`crate::files`]）：放进本机剪贴板，本机有程序粘贴时才去取内容。
    /// 放好了（放不了也要）调用 [`crate::files::RemoteOffer::ready`]
    ClipboardFiles(crate::files::RemoteOffer),
    /// 打开 / 关闭声音
    Audio(bool),
    /// 桌面模式切换。平台只会收到权限检查后的实际变化，不会收到被拒绝的请求。
    ViewOnly(bool),
    /// 让被控端的默认输出静音，不改变声音订阅。仅观看不能使用。
    HostMute(bool),
    Annotate {
        generation: u32,
        action: rete_proto::session::Annotation,
    },
    /// 打开 / 关闭控制端的麦克风（见 [`MicSink`]）
    Mic(bool),
    /// 控制端的摄像头：0 拔掉，非零是这次插入的代号。
    Camera(u32),
    CameraFrame {
        generation: u32,
        jpeg: bytes::Bytes,
    },
    /// 打开 / 关闭防窥模式（见 `rete_proto::session` 的"防窥模式"）。不支持的平台什么也不做
    Privacy(bool),
    /// 打开 / 关闭本会话的无线扩展屏
    Extend(bool),
    /// 切换独立扩展屏方向（true 横屏，false 竖屏）
    OrientExtension(bool),
    PositionExtension(rete_proto::handshake::ExtensionPosition),
    VirtualDisplay(rete_proto::session::VirtualDisplaySettings),
    VirtualLayout(Vec<rete_proto::session::VirtualMonitor>),
    /// 远程终端的请求：会话自己处理（[`super::terminal`]），不会到平台
    #[cfg(not(feature = "test-no-terminal"))]
    Terminal(TermRequest),
}

impl Request {
    /// 仅观看只放行音视频请求。新加的操作默认不允许。
    fn allowed_for_viewer(&self) -> bool {
        matches!(
            self,
            Self::Settings(_)
                | Self::Keyframe(_)
                | Self::View(_)
                | Self::Audio(_)
                | Self::HostPower(_)
        )
    }
}

/// 控制端要看的显示器（[`Request::View`]）落到这台被控端上（`displays` 个显示器，最多同时发 `max` 路）：
/// 去掉不存在的、重复的，多出来的不要；一个都不剩时看主显示器（第 0 个）。没有显示器时是空的
pub fn resolve_view(view: &[StreamView], displays: usize, max: u8) -> Vec<StreamView> {
    let mut out: Vec<StreamView> = Vec::with_capacity(view.len());
    let max = max.clamp(1, rete_proto::MAX_STREAMS) as usize;
    for v in view {
        if out.len() == max {
            break;
        }
        if (v.display as usize) < displays && !out.iter().any(|o| o.display == v.display) {
            out.push(*v);
        }
    }
    if out.is_empty() && displays > 0 {
        out.push(StreamView::display(0));
    }
    out
}

/// 会话怎么开始：控制端在握手里给的画质、要不要声音、看哪几个显示器、要不要防窥模式
#[derive(Debug, Clone, PartialEq)]
pub struct Start {
    /// 做过范围校验
    pub settings: QualitySettings,
    pub audio: bool,
    /// 看哪几个显示器（和 [`Request::View`] 一样没检查过；空的是只看主显示器）
    pub view: Vec<StreamView>,
    /// 一开始就要防窥模式（重连时控制端带上的，见 `rete_proto::session` 的"防窥模式"）
    pub privacy: bool,
}

/// 交给平台的发送端（[`serve`] 的 `platform` 拿到它们）
pub struct Senders {
    /// 控制消息：Hello、提示、显示器列表、光标、剪贴板……（按消息挑通道，见 [`super::queue`]）
    pub out: Outbox,
    /// 画面包：第 `i` 项是第 `i` 路（一共 `rete_proto::MAX_STREAMS` 路，见 `rete_proto::session` 的"多屏"）
    pub video: Vec<mpsc::Sender<Bytes>>,
    /// 声音包
    pub audio: mpsc::Sender<Bytes>,
    /// 剪贴板文件处理端（见 [`crate::files`]）。
    pub files: Option<crate::files::Files>,
}

/// 一个会话里各平台不同的事。方法都在会话的任务里依次调用，不会同时进来两个。
///
/// 会话随时可能在某个 `await` 处被取消（与服务器的连接断了、更换控制码……）：一定要做的清理放在 `Drop` 里，
/// [`Platform::stop`] 只做正常结束时要等的事（例如等编码线程退出，写任务才能把 Bye 发完）
pub trait Platform: Send {
    /// 平台自己的事（定时检查、别处来的广播……），见 [`Platform::next_event`]
    type Event: Send;

    /// 控制端确认了握手（见 `rete_proto::handshake` 的"确认"）：是真的在连，这时才在托盘、列表里显示它、
    /// Notify the local user, apply privacy mode, etc. Called after [`Platform::start`] (never before Confirm; see P7)
    fn confirmed(&mut self) {}

    /// Pure pre-warm before handshake confirmation (PRD-1 P7): pure calculation or cached,
    /// resource-free values only (for example codec-negotiation arithmetic or verdict input
    /// assembly). Must not enumerate displays, probe codecs/hardware, open capture devices,
    /// create encoder contexts, apply the privacy curtain, touch audio/mic/files/direct/camera,
    /// or perform requests before Confirm. Runs after handshake admission and before waiting for Confirm.
    fn prewarm(&mut self, _admitted: &Admitted) -> impl Future<Output = ()> + Send {
        std::future::ready(())
    }

    /// Who receives video acks. Taken once after confirmation; acks are handed over in the reader task, bypassing [`Platform::request`]
    fn acks(&self) -> Arc<dyn Acks>;

    /// Who receives controller mic audio. When control is allowed, hand it over in the reader task after confirmation, like video acks.
    /// 默认没有（收到的丢掉）：这个平台不接麦克风
    fn mic(&self) -> Option<Arc<dyn MicSink>> {
        None
    }

    /// Current microphone authority. Protected tickets must change after revocation.
    fn mic_protection(&self) -> MicProtection {
        MicProtection::Plain
    }

    /// Concrete refusal reason when the last [`Platform::start_mic`] failed
    /// without opening a device (for example `module_busy` when another
    /// session holds the microphone). `None` keeps authority-change semantics.
    fn mic_open_failure_reason(&self) -> Option<ReasonCode> {
        None
    }

    /// Read the current epoch from the control reader before enqueueing an enable.
    fn mic_protection_reader(&self) -> Option<Arc<dyn Fn() -> MicProtection + Send + Sync>> {
        None
    }

    /// Open only under the exact authority captured when the request was admitted.
    fn start_mic(&mut self, expected: MicProtection) -> impl Future<Output = Result<bool>> + Send {
        async move {
            if !expected.permits(self.mic_protection()) {
                return Ok(false);
            }
            self.request(Request::Mic(true)).await?;
            Ok(true)
        }
    }

    /// Session start (called only after handshake confirmation): send [`HostMsg::Hello`] and startup notices, start capture, setup, and audio
    fn start(&mut self, start: Start) -> impl Future<Output = Result<()>> + Send;

    /// Host-issued screen-capture approval target for this connection:
    /// `(display index, surface revision)` when local capture of the current
    /// surface is allowed, or `None` when approval is withheld or withdrawn.
    /// The revision must change whenever the displayed surface changes
    /// (monitor/display replacement, selection, or layout). Default: no approval.
    fn capture_approval_target(&self) -> Option<(u8, u32)> {
        None
    }

    /// Real occupancy/use state for a peripheral module in this session.
    /// `media.camera`: `InUse` while this session owns an open camera, `Busy`
    /// when the local camera is held by another session, `Free` otherwise.
    /// `input.gamepad`: `InUse` while this session has claimed virtual
    /// gamepads, `Free` after release.
    fn peripheral_occupancy(&self, _module: &str) -> PeripheralOccupancy {
        PeripheralOccupancy::Free
    }

    /// True while host privacy/curtain policy revokes controller peripherals.
    fn privacy_revokes_peripherals(&self) -> bool {
        false
    }

    /// Discard pending session input synchronously before asynchronous cleanup.
    fn revoke_input(&mut self) {}

    /// Permanently revoke session clipboard work before any asynchronous cleanup.
    fn revoke_clipboard(&mut self) {}

    /// Capture the clipboard instance that will handle the next file request.
    fn clipboard_authority(&mut self) -> ClipboardAuthority {
        ClipboardAuthority::Plain
    }

    /// 执行控制端的请求。返回错误时会话结束
    fn request(&mut self, req: Request) -> impl Future<Output = Result<()>> + Send;

    /// 等平台自己的下一件事（会话开始之后才等）。会和控制端的消息一起放在 `select!` 里：
    /// 必须能随时取消、不丢东西（等定时器、等通道可以；真正做事放在 [`Platform::event`] 里）
    fn next_event(&mut self) -> impl Future<Output = Self::Event> + Send;

    /// 处理 [`Platform::next_event`] 等到的事。返回错误时会话失败；本机用户停止共享时返回
    /// `Some`，让会话发 Bye 并正常结束，不等控制端自己断开，也不触发自动重连。
    fn event(
        &mut self,
        event: Self::Event,
    ) -> impl Future<Output = Result<Option<ByeReason>>> + Send;

    /// 视频确认超过期限，控制心跳仍正常也应结束会话，避免永久冻结画面。
    fn video_stalled(&self) -> bool {
        false
    }

    /// Snapshot exception terminated an active module subsession (M1).
    ///
    /// The core session stays up; the platform releases module-specific
    /// resources here. Known pilot modules are terminated by the session loop
    /// before this hook runs.
    fn module_terminated(
        &mut self,
        _module: &str,
        _reason: ReasonCode,
    ) -> impl Future<Output = Result<()>> + Send {
        std::future::ready(Ok(()))
    }

    /// 终端会话开终端用的（见 [`super::terminal`]）。会话一开始取一次；默认没有：这个平台开不了终端
    /// （它的 [`super::Gate::terminal`] 也不该让终端会话进来）
    #[cfg(not(feature = "test-no-terminal"))]
    fn terminals(&self) -> Option<Arc<TermHost>> {
        None
    }

    /// 会话正常结束：停掉还拿着发送端的东西（编码线程、声音订阅），写任务才能把排着的（例如 Bye）发完
    fn stop(self) -> impl Future<Output = ()> + Send
    where
        Self: Sized;
}

/// 两种平台部分里的一种：[`serve`] 的 `platform` 按握手里控制端要的挑一个（桌面版：桌面会话、终端会话，
/// 终端会话不采集、不编码，平台部分很不一样）
pub enum Either<A, B> {
    Left(A),
    Right(B),
}

impl<A: Platform, B: Platform> Platform for Either<A, B> {
    type Event = Either<A::Event, B::Event>;

    fn confirmed(&mut self) {
        match self {
            Either::Left(a) => a.confirmed(),
            Either::Right(b) => b.confirmed(),
        }
    }

    async fn prewarm(&mut self, admitted: &Admitted) {
        match self {
            Either::Left(a) => a.prewarm(admitted).await,
            Either::Right(b) => b.prewarm(admitted).await,
        }
    }

    fn capture_approval_target(&self) -> Option<(u8, u32)> {
        match self {
            Either::Left(a) => a.capture_approval_target(),
            Either::Right(b) => b.capture_approval_target(),
        }
    }

    fn peripheral_occupancy(&self, module: &str) -> PeripheralOccupancy {
        match self {
            Either::Left(a) => a.peripheral_occupancy(module),
            Either::Right(b) => b.peripheral_occupancy(module),
        }
    }

    fn privacy_revokes_peripherals(&self) -> bool {
        match self {
            Either::Left(a) => a.privacy_revokes_peripherals(),
            Either::Right(b) => b.privacy_revokes_peripherals(),
        }
    }

    fn acks(&self) -> Arc<dyn Acks> {
        match self {
            Either::Left(a) => a.acks(),
            Either::Right(b) => b.acks(),
        }
    }

    fn mic(&self) -> Option<Arc<dyn MicSink>> {
        match self {
            Either::Left(a) => a.mic(),
            Either::Right(b) => b.mic(),
        }
    }

    fn mic_protection(&self) -> MicProtection {
        match self {
            Either::Left(a) => a.mic_protection(),
            Either::Right(b) => b.mic_protection(),
        }
    }

    fn mic_open_failure_reason(&self) -> Option<ReasonCode> {
        match self {
            Either::Left(a) => a.mic_open_failure_reason(),
            Either::Right(b) => b.mic_open_failure_reason(),
        }
    }

    fn mic_protection_reader(&self) -> Option<Arc<dyn Fn() -> MicProtection + Send + Sync>> {
        match self {
            Either::Left(a) => a.mic_protection_reader(),
            Either::Right(b) => b.mic_protection_reader(),
        }
    }

    async fn start_mic(&mut self, expected: MicProtection) -> Result<bool> {
        match self {
            Either::Left(a) => a.start_mic(expected).await,
            Either::Right(b) => b.start_mic(expected).await,
        }
    }

    async fn start(&mut self, start: Start) -> Result<()> {
        match self {
            Either::Left(a) => a.start(start).await,
            Either::Right(b) => b.start(start).await,
        }
    }

    fn clipboard_authority(&mut self) -> ClipboardAuthority {
        match self {
            Either::Left(a) => a.clipboard_authority(),
            Either::Right(b) => b.clipboard_authority(),
        }
    }

    fn revoke_input(&mut self) {
        match self {
            Either::Left(a) => a.revoke_input(),
            Either::Right(b) => b.revoke_input(),
        }
    }

    fn revoke_clipboard(&mut self) {
        match self {
            Either::Left(a) => a.revoke_clipboard(),
            Either::Right(b) => b.revoke_clipboard(),
        }
    }

    async fn request(&mut self, req: Request) -> Result<()> {
        match self {
            Either::Left(a) => a.request(req).await,
            Either::Right(b) => b.request(req).await,
        }
    }

    async fn next_event(&mut self) -> Self::Event {
        match self {
            Either::Left(a) => Either::Left(a.next_event().await),
            Either::Right(b) => Either::Right(b.next_event().await),
        }
    }

    async fn event(&mut self, event: Self::Event) -> Result<Option<ByeReason>> {
        match (self, event) {
            (Either::Left(a), Either::Left(e)) => a.event(e).await,
            (Either::Right(b), Either::Right(e)) => b.event(e).await,
            _ => Ok(None),
        }
    }

    fn video_stalled(&self) -> bool {
        match self {
            Either::Left(a) => a.video_stalled(),
            Either::Right(b) => b.video_stalled(),
        }
    }

    async fn module_terminated(&mut self, module: &str, reason: ReasonCode) -> Result<()> {
        match self {
            Either::Left(a) => a.module_terminated(module, reason).await,
            Either::Right(b) => b.module_terminated(module, reason).await,
        }
    }

    #[cfg(not(feature = "test-no-terminal"))]
    fn terminals(&self) -> Option<Arc<TermHost>> {
        match self {
            Either::Left(a) => a.terminals(),
            Either::Right(b) => b.terminals(),
        }
    }

    async fn stop(self) {
        match self {
            Either::Left(a) => a.stop().await,
            Either::Right(b) => b.stop().await,
        }
    }
}

/// 一个会话，从端到端握手到结束。
///
/// * `gate`：让不让这个控制端进来（拒绝时返回错误，还没有调用 `platform`）；
/// * `video_queue` / `audio_queue`：画面、声音的发送队列有多长（见 [`HostStreams::open`]）；
/// * `on_action`：仅在设备操作会话确认后调用一次，不创建普通会话的 `platform`；
/// * `platform`: build this session's platform part after handshake admission; call [`Platform::start`] and
///   [`Platform::confirmed`] (no platform-side work before Confirm; see P7).
pub async fn serve<P, F, A>(
    inc: Incoming,
    gate: &dyn Gate,
    video_queue: usize,
    audio_queue: usize,
    on_action: impl FnOnce(&Admitted, DeviceAction) -> A,
    platform: F,
) -> Result<()>
where
    P: Platform,
    F: FnOnce(&Admitted, Senders) -> P,
    A: Future<Output = DeviceActionStatus> + Send,
{
    let session_id = inc.session_id;
    let mut kick = inc.kick.clone();
    let (mut io, mut admitted) = match HostStreams::open(&inc, video_queue, audio_queue, gate).await
    {
        Ok(r) => r,
        Err(e) => {
            warn!(session_id, "controller not admitted: {e:#}");
            return Err(e);
        }
    };
    if admitted.admission == Admission::Known {
        info!(session_id, "a known controller connected");
    }
    let policy = gate.view_only();
    let enforcer = SessionModeEnforcer::new();
    let support = mode_support(gate.terminal(), gate.application(), gate.extension());
    if let SessionMode::DeviceAction(action) = admitted.mode {
        // IK 的第一条消息可被重放：必须先解开本次握手的确认，再检查本机是否已经断开或撤销配对。
        // 不启动采集、终端或输入处理，也不接收第二个操作。
        let reply = tokio::select! {
            biased;
            _ = kick.changed() => HostMsg::Bye(*kick.borrow()),
            () = tokio::time::sleep(CONFIRM_TIMEOUT) => bail!("unconfirmed device action"),
            confirmed = io.incoming.confirmation() => {
                confirmed?;
                if kick.has_changed().unwrap_or(true) || !gate.is_known(&admitted.key) {
                    HostMsg::Bye(ByeReason::Kicked)
                } else if matches!(
                    enforcer.admit_wire(admitted.mode, *policy.borrow(), support),
                    SessionAdmission::Refused(_)
                ) {
                    HostMsg::DeviceAction(DeviceActionStatus::Unavailable)
                } else {
                    info!(session_id, ?action, "confirmed device action");
                    HostMsg::DeviceAction(on_action(&admitted, action).await)
                }
            }
        };
        io.out.send(&reply)?;
        return io.close(session_id, Ok(())).await;
    }
    // Host settings can change after the verdict: apply the M0-24 pure admission gate again.
    let restricted = *policy.borrow();
    match enforcer.admit_wire(admitted.mode, restricted, support) {
        SessionAdmission::Open {
            downgraded_from, ..
        } => {
            if downgraded_from.is_some() {
                admitted.mode = SessionMode::ViewOnly;
            }
        }
        SessionAdmission::Refused(_) => {
            io.out.send(&HostMsg::Bye(ByeReason::Kicked))?;
            return io.close(session_id, Ok(())).await;
        }
    }
    let out = io.out.clone();
    let started = io.started();
    let mut platform = platform(
        &admitted,
        Senders {
            out: io.out.clone(),
            video: io.video.clone(),
            audio: io.audio.clone(),
            files: io.files.clone(),
        },
    );
    #[cfg(feature = "test-no-terminal")]
    if admitted.mode == SessionMode::Terminal {
        return io
            .close(
                session_id,
                Err(anyhow::anyhow!(
                    "remote terminal is not included in this build"
                )),
            )
            .await;
    }
    // A terminal session keeps its terminals while the task runs.
    // N7: a terminal is opened only when the pure gate allows the terminal module in
    // the effective session mode (Terminal standalone); Desktop is always forbidden.
    #[cfg(not(feature = "test-no-terminal"))]
    let mut terms = (admitted.mode == SessionMode::Terminal
        && enforcer
            .check_wire_module("terminal", admitted.mode, None)
            .is_allowed())
    .then(|| platform.terminals())
    .flatten()
    .map(|host| host.session(admitted.key, session_id, out.clone()));
    let module_decision = |sid: u64, module: &str| gate.module_decision(sid, module);
    let enforcement = gate.enforcement();
    io.incoming.set_mic_protection_reader(platform.mic_protection_reader());
    let result = drive(
        session_id,
        &admitted,
        &mut platform,
        &out,
        &mut io.incoming,
        policy,
        io.files.as_ref(),
        &mut kick,
        &mut io.writer,
        #[cfg(not(feature = "test-no-terminal"))]
        &mut terms,
        &|| started.notify_one(),
        &module_decision,
        enforcement,
    )
    .await;
    // 先停掉还拿着发送端的东西，写任务才能把排着的（例如 Bye）发完
    #[cfg(not(feature = "test-no-terminal"))]
    drop(terms);
    platform.stop().await;
    drop(out);
    io.close(session_id, result).await
}

/// 会话的主循环（见模块说明）。正常结束（控制端断开、发了 Bye）时为 `Ok`。
/// `started`: called after the controller confirms the handshake and the session starts; direct paths start only then (see [`crate::direct`])
#[allow(clippy::too_many_arguments)]
async fn drive<P: Platform>(
    session_id: u64,
    admitted: &Admitted,
    platform: &mut P,
    out: &Outbox,
    incoming: &mut ControllerReceiver,
    mut policy: watch::Receiver<bool>,
    files: Option<&crate::files::Files>,
    kick: &mut watch::Receiver<ByeReason>,
    writer: &mut Writer,
    #[cfg(not(feature = "test-no-terminal"))] terms: &mut Option<SessionTerms>,
    started: &(dyn Fn() + Sync),
    module_decision: &(dyn Fn(u64, &str) -> Decision + Sync),
    enforcement: Option<Arc<EnforcementHub>>,
) -> Result<()> {
    // 本机用户可能在端到端握手期间已经点了断开，不能先开始采集再处理这个通知。
    if kick.has_changed().unwrap_or(false) {
        platform.revoke_input();
        platform.revoke_clipboard();
        out.send(&HostMsg::Bye(*kick.borrow_and_update()))?;
        return Ok(());
    }
    let desktop = matches!(admitted.mode, SessionMode::Desktop | SessionMode::ViewOnly);
    let mut view_only = admitted.mode == SessionMode::ViewOnly;
    let mut confirm = incoming.confirmation();
    let mut confirmed = false;
    let confirm_by = Instant::now() + CONFIRM_TIMEOUT;
    // Pure pre-warm (PRD-1 P7) may overlap the Confirm flight; all capture/curtain/audio/mic/
    // files/direct/camera/request side effects still happen only after Confirm below.
    platform.prewarm(admitted).await;
    let mut watchdog = tokio::time::interval(WATCHDOG);
    watchdog.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    // 被控端服务还在（踢人的发送端还在）
    let mut kickable = true;
    let mut locked = false;
    let mut requested = desktop.then_some(view_only);
    let enforcer = SessionModeEnforcer::new();
    let audit = enforcement.as_ref().and_then(|hub| hub.audit_sink());
    let mut audit_failures = audit.as_ref().and_then(|sink| sink.subscribe_fail_closed());
    let mut snapshots = SnapshotSupervisor::with_audit_identity(
        session_id,
        audit,
        peer_device_from_public_key(&admitted.key),
        random_session_audit_id(),
    );
    let mut signals = enforcement.as_ref().map(|hub| hub.subscribe());
    let exclusive = enforcement
        .as_ref()
        .map(|hub| hub.exclusive_arbiter())
        .unwrap_or_else(|| Arc::new(ExclusiveModuleArbiter::new()));
    let mut deadline_at = next_deadline_instant(&snapshots);
    let mut mic = MicSession::default();
    let mut waiting_mic: Option<(MicProtection, Option<MicArrival>)> = None;
    let mut pending_terminals: Vec<PendingTerminal> = Vec::new();
    let mut pending_files: Option<PendingFiles> = None;
    let mut file_transfer_notices = FileTransferNotices::default();
    let mut capture_approvals = CaptureApprovalNotices::default();
    let mut peripherals = PeripheralLifecycle::new();

    let result: Result<()> = async {
    loop {
        if kick.has_changed().unwrap_or(false) {
            out.send(&HostMsg::Bye(*kick.borrow_and_update()))?;
            return Ok(());
        }
        // 本机撤销权限优先于已排队的操作。解除限制只解锁开关，不替观看者开启控制。
        let restricted = *policy.borrow_and_update();
        if !desktop && restricted {
            out.send(&HostMsg::Bye(ByeReason::Kicked))?;
            return Ok(());
        }
        file_transfer_notices.retry_pending(out);
        mic.retry_pending(out);
        peripherals.retry_pending(out);
        if confirmed {
            capture_approvals.sync(out, platform.capture_approval_target())?;
            if desktop {
                if platform.privacy_revokes_peripherals() {
                    if !peripherals.privacy_revoked() {
                        match peripherals
                            .revoke_all(
                                out,
                                platform,
                                incoming,
                                &mut snapshots,
                                &mut mic,
                                ReasonCode::PolicyDenied,
                            )
                            .await
                        {
                            Ok(()) => peripherals.set_privacy_revoked(true),
                            Err(e) => {
                                // Leave the latch clear so revocation is retried
                                // on the next loop turn.
                                warn!(session_id, "can't revoke peripherals for privacy: {e:#}");
                            }
                        }
                        deadline_at = next_deadline_instant(&snapshots);
                    }
                } else {
                    peripherals.set_privacy_revoked(false);
                }
                peripherals.reconcile_platform(out, platform, &mut snapshots);
                peripherals.sync_occupancy(
                    out,
                    platform,
                    &mic,
                    &exclusive,
                    session_id,
                );
            }
        }
        if confirmed && desktop && (requested.is_some() || locked != restricted) {
            locked = restricted;
            let on = requested.take().unwrap_or(view_only) || locked;
            let mode_changed = on != view_only;
            if mode_changed {
                if let Some(files) = files {
                    files.set_paused(on);
                }
                incoming.set_mic(if on { None } else { plain_mic_sink(platform) });
            }
            // 先确认模式，再重新公布控制能力，控制端不会把它们当作仅观看期间的过期消息。
            out.send(&HostMsg::ViewOnly { on, locked })?;
            if mode_changed {
                view_only = on;
                if on {
                    // Revoke capture before awaiting platform mode work so a
                    // policy-locked view-only transition withdraws immediately.
                    capture_approvals.revoke(out)?;
                }
                if on && mic.active {
                    snapshots.release("media.mic", 0);
                }
                platform.request(Request::ViewOnly(on)).await?;
                if on {
                    mic.active = false;
                    mic.lease = None;
                    if matches!(mic.authority, Some(MicProtection::Protected(_))) {
                        mic.cancel_pending(out);
                        snapshots.release("media.mic", 0);
                        mic.authority = None;
                    }
                    if let Err(e) = peripherals
                        .revoke_all(
                            out,
                            platform,
                            incoming,
                            &mut snapshots,
                            &mut mic,
                            ReasonCode::SessionModeForbidden,
                        )
                        .await
                    {
                        warn!(session_id, "can't revoke peripherals for view-only: {e:#}");
                    }
                    peripherals.sync_occupancy(
                        out,
                        platform,
                        &mic,
                        &exclusive,
                        session_id,
                    );
                    deadline_at = next_deadline_instant(&snapshots);
                }
                let effective = if view_only || *policy.borrow() {
                    SessionMode::ViewOnly
                } else {
                    admitted.mode
                };
                file_transfer_notices.refresh(
                    out,
                    effective,
                    &enforcer,
                    &snapshots,
                    session_id,
                    module_decision,
                );
            }
        }
        // Re-sync after effective view-only changes so revocation or
        // re-approval follows the newly observed platform surface immediately.
        if confirmed {
            capture_approvals.sync(out, platform.capture_approval_target())?;
        }
        if confirmed && (waiting_mic.is_some() || mic.authority.is_some()) {
            let current = platform.mic_protection();
            if view_only && waiting_mic.take().is_some() {
                send_module_refusal(out, "media.mic", 0, 0, ReasonCode::SessionModeForbidden);
            } else if let Some((expected, _)) = &waiting_mic
                && !expected.permits(current)
            {
                let (expected, _) = waiting_mic.take().unwrap();
                deny_mic_protection(out, expected, current)?;
            }
            if mic.retire_stale(current, platform, incoming, out, &mut snapshots).await? {
                deadline_at = next_deadline_instant(&snapshots);
            }
        }
        tokio::select! {
            Ok(()) = policy.changed() => continue,
            c = &mut confirm, if !confirmed => {
                // 读任务没等到确认就结束了：会话的结果是读任务的错误（见 HostStreams::close）
                if c.is_err() {
                    return Ok(());
                }
                confirmed = true;
                info!(session_id, "the controller confirmed the handshake");
                // No platform-side work before handshake confirmation (P7): requests, capture, audio, mic, files, and direct path all happen after this.
                let mut announce = None;
                let mut applied_view_only = None;
                if desktop {
                    let restricted_now = *policy.borrow();
                    if requested.is_some() || locked != restricted_now {
                        locked = restricted_now;
                        let on = requested.take().unwrap_or(view_only) || locked;
                        if on != view_only {
                            if let Some(files) = files {
                                files.set_paused(on);
                            }
                            view_only = on;
                            applied_view_only = Some(on);
                        }
                        announce = Some((on, locked));
                    }
                }
                if let Some(files) = files {
                    files.set_paused(view_only);
                }
                // Only after the mode state is settled do post-confirm tasks (files, camera, etc.) start.
                incoming.confirmed();
                if !view_only {
                    incoming.set_mic(plain_mic_sink(platform));
                }
                incoming.set_acks(platform.acks());
                // Fail closed for a new risky terminal session when audit storage
                // is unavailable, before starting capture/terminal work.
                if admitted.mode == SessionMode::Terminal
                    && snapshots.check_new_session("terminal").is_err()
                {
                    refuse_standalone_terminal(
                        session_id,
                        platform,
                        out,
                        #[cfg(not(feature = "test-no-terminal"))]
                        terms,
                        ReasonCode::AuditUnavailable,
                    )
                    .await?;
                    return Ok(());
                }
                // Capture no longer starts before confirmation: the platform session starts only after Confirm.
                platform
                    .start(Start {
                        settings: admitted.settings,
                        audio: admitted.audio,
                        view: admitted.view.clone(),
                        privacy: !view_only && admitted.privacy,
                    })
                    .await?;
                info!(session_id, "session started");
                if let Some((on, locked)) = announce {
                    out.send(&HostMsg::ViewOnly { on, locked })?;
                }
                // Host switched to view-only during the handshake: hand the mode change to the platform after Start (never request it before Start).
                if let Some(on) = applied_view_only {
                    platform.request(Request::ViewOnly(on)).await?;
                }
                // Host-issued file transfer upload approvals after Start and startup mode notices.
                let effective = if view_only || *policy.borrow() {
                    SessionMode::ViewOnly
                } else {
                    admitted.mode
                };
                file_transfer_notices.start(
                    out,
                    session_id,
                    effective,
                    &enforcer,
                    &snapshots,
                    module_decision,
                );
                // Active module snapshots are captured at session start after Confirm.
                if admitted.mode == SessionMode::Terminal {
                    let decision = module_decision(session_id, "terminal");
                    let now = unix_now();
                    let immediate = matches!(
                        &decision,
                        Decision::Deny {
                            reason: ReasonCode::PolicyDenied
                        }
                    );
                    snapshots.capture(ModuleKey::module("terminal"), decision.clone(), now);
                    deadline_at = next_deadline_instant(&snapshots);
                    if immediate {
                        let terminations = snapshots.policy_decision(
                            "terminal",
                            &Decision::deny(ReasonCode::PolicyDenied),
                            now,
                        );
                        let end_session =
                            standalone_terminal_session_ended(admitted.mode, &terminations);
                        apply_terminations(
                            terminations,
                            session_id,
                            platform,
                            incoming,
                            out,
                            #[cfg(not(feature = "test-no-terminal"))]
                            terms,
                            &mut mic,
                            &mut pending_terminals,
                            files,
                            &mut pending_files,
                            &mut file_transfer_notices,
                            &mut peripherals,
                            &mut snapshots,
                        )
                        .await?;
                        if end_session {
                            // PRD-2 standalone session diagram: a detailed Deny
                            // ends the standalone terminal session after the
                            // refusal has been sent and the shell terminated.
                            return Ok(());
                        }
                        deadline_at = next_deadline_instant(&snapshots);
                    } else if let Decision::Deny { reason } = decision {
                        // Any other detailed deny at session start also ends the
                        // standalone terminal session with its own reason.
                        refuse_standalone_terminal(
                            session_id,
                            platform,
                            out,
                            #[cfg(not(feature = "test-no-terminal"))]
                            terms,
                            reason,
                        )
                        .await?;
                        return Ok(());
                    }
                }
                platform.confirmed();
                #[cfg(not(feature = "test-no-terminal"))]
                if let Some(t) = terms {
                    t.confirmed(&admitted.name);
                }
                started();
            }
            () = tokio::time::sleep_until(confirm_by), if !confirmed => {
                bail!("the controller didn't confirm the handshake");
            }
            () = wait_mic_turn(&waiting_mic), if waiting_mic.is_some() => {
                let (expected, arrival) = waiting_mic.take().unwrap();
                let current = platform.mic_protection();
                let restricted = view_only || *policy.borrow();
                let effective = if restricted { SessionMode::ViewOnly } else { admitted.mode };
                if !enforcer.module_allowed("media.mic", effective, None) {
                    send_module_refusal(out, "media.mic", 0, 0, ReasonCode::SessionModeForbidden);
                } else if platform.privacy_revokes_peripherals() {
                    send_module_refusal(out, "media.mic", 0, 0, ReasonCode::PolicyDenied);
                } else if expected.permits(current) {
                    mic.admit(session_id, expected, arrival, &exclusive, module_decision,
                        &mut snapshots, platform, incoming, out).await?;
                    deadline_at = next_deadline_instant(&snapshots);
                } else {
                    deny_mic_protection(out, expected, current)?;
                }
            }
            req = incoming.recv_sequenced(), if confirmed && waiting_mic.is_none() => {
                let Some((req, mic_arrival)) = req else { return Ok(()); };
                match req {
                    Request::ViewOnly(on) => requested = desktop.then_some(on),
                    #[cfg(not(feature = "test-no-terminal"))]
                    Request::Terminal(r) => {
                        let effective = if view_only { SessionMode::ViewOnly } else { admitted.mode };
                        let mode_allowed = enforcer.module_allowed("terminal", effective, None);
                        let blocked = snapshots.blocked_reason("terminal");
                        let snapshot = snapshots.decision("terminal").cloned();
                        if !mode_allowed {
                            super::terminal::refuse(out, &r, ReasonCode::SessionModeForbidden);
                        } else if let Some(reason) = blocked {
                            super::terminal::refuse(out, &r, reason);
                        } else {
                            let decision = match snapshot {
                                Some(decision) => decision,
                                None => {
                                    let decision = module_decision(session_id, "terminal");
                                    if matches!(&r, TermRequest::Open { .. })
                                        && !matches!(decision, Decision::Deny { .. })
                                    {
                                        let now = unix_now();
                                        snapshots.capture(
                                            ModuleKey::module("terminal"),
                                            decision.clone(),
                                            now,
                                        );
                                        deadline_at = next_deadline_instant(&snapshots);
                                    }
                                    decision
                                }
                            };
                            match decision {
                                Decision::Allow { constraints } => {
                                    let starts_module =
                                        matches!(&r, TermRequest::Open { .. });
                                    if starts_module
                                        && snapshots.check_new_session("terminal").is_err()
                                    {
                                        super::terminal::refuse(
                                            out,
                                            &r,
                                            ReasonCode::AuditUnavailable,
                                        );
                                    } else if constraints.read_only
                                        && matches!(&r, TermRequest::Input { .. })
                                    {
                                        // terminal read_only semantics: OutputOnly.
                                    } else {
                                        match terms {
                                            Some(t) => t.handle(r).await,
                                            None => super::terminal::unavailable(out, &r),
                                        }
                                    }
                                }
                                Decision::Pending { .. } => {
                                    // Pending terminal requests wait for approval and are
                                    // tracked until approval allow/expiry/termination or a
                                    // controller Close. The remote approval channel (M1 #35)
                                    // owns grant delivery.
                                    match &r {
                                        TermRequest::Open { id, .. } => {
                                            let id = *id;
                                            if !pending_terminals
                                                .iter()
                                                .any(|pending| pending.terminal_id == id)
                                            {
                                                let request_id = fresh_request_id();
                                                pending_terminals.push(PendingTerminal {
                                                    request_id,
                                                    terminal_id: id,
                                                    open: r.clone(),
                                                });
                                                send_approval_notice(
                                                    out, "terminal", 0, id, request_id, 1, 0,
                                                );
                                            }
                                        }
                                        TermRequest::Close { id } => {
                                            let id = *id;
                                            let before = pending_terminals.len();
                                            pending_terminals
                                                .retain(|pending| pending.terminal_id != id);
                                            if pending_terminals.len() != before
                                                && pending_terminals.is_empty()
                                            {
                                                snapshots.release("terminal", 0);
                                                deadline_at =
                                                    next_deadline_instant(&snapshots);
                                            }
                                        }
                                        _ => {}
                                    }
                                }
                                Decision::Deny { reason } => {
                                    super::terminal::refuse(out, &r, reason);
                                }
                            }
                        }
                    }
                    Request::Mic(on) => {
                        let (expected, arrival) = mic_arrival.unwrap_or((MicProtection::Plain, None));
                        if !on {
                            mic.disable(platform, incoming, out, &mut snapshots).await?;
                            deadline_at = next_deadline_instant(&snapshots);
                            continue;
                        }
                        let current = platform.mic_protection();
                        let effective = if view_only { SessionMode::ViewOnly } else { admitted.mode };
                        if platform.privacy_revokes_peripherals() {
                            send_module_refusal(out, "media.mic", 0, 0, ReasonCode::PolicyDenied);
                        } else if !expected.permits(current) {
                            // A receipt can witness loss even if control has already returned.
                            let loss = match (expected, current) {
                                (MicProtection::Blocked, _) => MicProtection::Blocked,
                                (_, MicProtection::Blocked) => MicProtection::Blocked,
                                (MicProtection::NoControl, _) => MicProtection::NoControl,
                                _ => current,
                            };
                            if mic.retire_stale(loss, platform, incoming, out, &mut snapshots).await? {
                                deadline_at = next_deadline_instant(&snapshots);
                            } else {
                                deny_mic_protection(out, expected, current)?;
                            }
                        } else if !enforcer.module_allowed("media.mic", effective, None) {
                            send_module_refusal(out, "media.mic", 0, 0, ReasonCode::SessionModeForbidden);
                        } else if let Some(reason) = snapshots.blocked_reason("media.mic") {
                            send_module_refusal(out, "media.mic", 0, 0, reason);
                        } else {
                            // Retain the ticket while the event loop waits for receive order.
                            waiting_mic = Some((expected, arrival));
                        }
                    }
                    Request::ClipboardFiles(offer) => {
                        let effective = if view_only || *policy.borrow() {
                            SessionMode::ViewOnly
                        } else {
                            admitted.mode
                        };
                        if !enforcer.module_allowed("clipboard.files", effective, None) {
                            offer.ready();
                            send_module_refusal(
                                out,
                                "clipboard.files",
                                0,
                                0,
                                ReasonCode::SessionModeForbidden,
                            );
                            continue;
                        }
                        if let Some(reason) = snapshots.blocked_reason("clipboard.files") {
                            offer.ready();
                            send_module_refusal(out, "clipboard.files", 0, 0, reason);
                            continue;
                        }
                        let authority = platform.clipboard_authority();
                        let decision = match snapshots.decision("clipboard.files").cloned() {
                            Some(decision) => decision,
                            None => {
                                let decision = module_decision(session_id, "clipboard.files");
                                if matches!(
                                    decision,
                                    Decision::Allow { .. } | Decision::Pending { .. }
                                ) {
                                    let now = unix_now();
                                    snapshots.capture(
                                        ModuleKey::module("clipboard.files"),
                                        decision.clone(),
                                        now,
                                    );
                                    deadline_at = next_deadline_instant(&snapshots);
                                }
                                decision
                            }
                        };
                        match decision {
                            Decision::Allow { constraints } => {
                                if constraints.read_only {
                                    // DownloadOnly: host->controller download stays
                                    // available; controller->host upload is blocked.
                                    offer.ready();
                                } else {
                                    if !authority.matches(&platform.clipboard_authority()) {
                                        offer.ready();
                                        send_module_refusal(
                                            out,
                                            "clipboard.files",
                                            0,
                                            0,
                                            ReasonCode::ApprovalDenied,
                                        );
                                        continue;
                                    }
                                    if let Some(files) = files
                                        && !view_only
                                    {
                                        files.set_paused(false);
                                    }
                                    platform.request(Request::ClipboardFiles(offer)).await?;
                                }
                            }
                            Decision::Pending { .. } => {
                                let request_id = fresh_request_id();
                                if let Some(previous) = pending_files.replace(PendingFiles {
                                    request_id,
                                    offer,
                                    authority,
                                }) {
                                    previous.offer.ready();
                                    send_module_refusal(
                                        out,
                                        "clipboard.files",
                                        0,
                                        0,
                                        ReasonCode::ApprovalDenied,
                                    );
                                }
                                send_approval_notice(
                                    out,
                                    "clipboard.files",
                                    0,
                                    0,
                                    request_id,
                                    1,
                                    0,
                                );
                            }
                            Decision::Deny { reason } => {
                                offer.ready();
                                send_module_refusal(out, "clipboard.files", 0, 0, reason);
                            }
                        }
                    }
                    req => {
                        if (view_only || *policy.borrow()) && !req.allowed_for_viewer() {
                            continue;
                        }
                        let effective = if view_only { SessionMode::ViewOnly } else { admitted.mode };
                        match req {
                            Request::Camera(generation) => {
                                let effective_mode = if view_only || *policy.borrow() {
                                    SessionMode::ViewOnly
                                } else {
                                    admitted.mode
                                };
                                peripherals
                                    .handle_camera(
                                        out,
                                        platform,
                                        &mut snapshots,
                                        session_id,
                                        generation,
                                        effective_mode,
                                        &enforcer,
                                        module_decision,
                                    )
                                    .await?;
                                deadline_at = next_deadline_instant(&snapshots);
                                continue;
                            }
                            Request::Input(mut events) => {
                                let released = events
                                    .iter()
                                    .any(|event| matches!(event, InputEvent::ReleaseAll));
                                if released {
                                    peripherals
                                        .release_gamepad_on_release(out, &mut snapshots);
                                }
                                let gamepad_events: Vec<InputEvent> = events
                                    .iter()
                                    .filter(|event| is_gamepad_event(event))
                                    .cloned()
                                    .collect();
                                events.retain(|event| !is_gamepad_event(event));
                                if !events.is_empty() {
                                    platform.request(Request::Input(events)).await?;
                                }
                                // An explicit ReleaseAll already resets every
                                // gamepad on the platform; do not reopen a
                                // pending approval for trailing rest events.
                                if !released && !gamepad_events.is_empty() {
                                    let effective_mode = if view_only || *policy.borrow() {
                                        SessionMode::ViewOnly
                                    } else {
                                        admitted.mode
                                    };
                                    peripherals
                                        .handle_gamepad_events(
                                            out,
                                            platform,
                                            &mut snapshots,
                                            session_id,
                                            gamepad_events,
                                            effective_mode,
                                            &enforcer,
                                            module_decision,
                                        )
                                        .await?;
                                    deadline_at = next_deadline_instant(&snapshots);
                                }
                                continue;
                            }
                            req => {
                                if let Some(module) = request_module(&req) {
                                    match enforcer.check_wire_module(module, effective, None) {
                                        ModuleModeDecision::Allow => {}
                                        ModuleModeDecision::Deny { reason } => {
                                            if let Request::ClipboardFiles(offer) = &req {
                                                offer.ready();
                                            }
                                            send_module_refusal(out, module, 0, 0, reason);
                                            continue;
                                        }
                                    }
                                }
                                platform.request(req).await?;
                            }
                        }
                    }
                }
            }
            read = next_enforcement_signal(&mut signals), if signals.is_some() => {
                let mut start_terminal = false;
                let mut start_mic = false;
                let mut start_files = false;
                let mut start_camera = false;
                let mut start_gamepad = false;
                let mut policy_file_transfer: Option<String> = None;
                let terminations = match read {
                    EnforcementRead::Signal(signal) => {
                        if signal.applies_to(session_id)
                            && let EnforcementSignal::PolicyDecision {
                                module, decision, ..
                            } = &signal
                        {
                            let allow = matches!(decision, Decision::Allow { .. });
                            match module.as_str() {
                                "terminal" => {
                                    if allow {
                                        start_terminal = true;
                                    }
                                }
                                "media.mic" => {
                                    if allow {
                                        start_mic = !mic.reject_unbound_allow(
                                            platform, incoming, out, &mut snapshots,
                                        ).await?;
                                    }
                                }
                                "clipboard.files" => {
                                    policy_file_transfer = Some(module.clone());
                                    if allow {
                                        start_files = true;
                                    }
                                }
                                "files.manager" => {
                                    policy_file_transfer = Some(module.clone());
                                }
                                "media.camera" => {
                                    if allow {
                                        start_camera = true;
                                    }
                                }
                                "input.gamepad" => {
                                    if allow {
                                        start_gamepad = true;
                                    }
                                }
                                _ => {}
                            }
                        }
                        snapshots.on_signal(&signal)
                    }
                    EnforcementRead::Lagged(skipped) => {
                        warn!(
                            session_id,
                            skipped,
                            "enforcement signal receiver lagged; failing closed for active snapshots"
                        );
                        snapshots.on_lagged(unix_now())
                    }
                };
                let end_session =
                    standalone_terminal_session_ended(admitted.mode, &terminations);
                apply_terminations(
                    terminations,
                    session_id,
                    platform,
                    incoming,
                    out,
                    #[cfg(not(feature = "test-no-terminal"))]
                    terms,
                    &mut mic,
                    &mut pending_terminals,
                    files,
                    &mut pending_files,
                    &mut file_transfer_notices,
                    &mut peripherals,
                    &mut snapshots,
                )
                .await?;
                if end_session {
                    return Ok(());
                }
                #[cfg(not(feature = "test-no-terminal"))]
                if start_terminal {
                    start_pending_terminal_requests(
                        &snapshots,
                        out,
                        terms,
                        &mut pending_terminals,
                    )
                    .await;
                }
                #[cfg(feature = "test-no-terminal")]
                let _ = start_terminal;
                if start_mic {
                    let restricted = view_only || *policy.borrow();
                    start_pending_mic_after_approval(
                        session_id,
                        admitted,
                        restricted,
                        &enforcer,
                        &exclusive,
                        &mut snapshots,
                        platform,
                        incoming,
                        out,
                        &mut mic,
                    )
                    .await?;
                }
                if start_files {
                    let restricted = view_only || *policy.borrow();
                    start_pending_files_after_approval(
                        admitted,
                        restricted,
                        &enforcer,
                        &mut snapshots,
                        platform,
                        out,
                        files,
                        &mut pending_files,
                    )
                    .await?;
                }
                if start_camera {
                    let restricted = view_only || *policy.borrow();
                    let effective = if restricted {
                        SessionMode::ViewOnly
                    } else {
                        admitted.mode
                    };
                    peripherals
                        .start_pending_camera_after_approval(
                            out,
                            platform,
                            &mut snapshots,
                            effective,
                            &enforcer,
                        )
                        .await?;
                }
                if start_gamepad {
                    let restricted = view_only || *policy.borrow();
                    let effective = if restricted {
                        SessionMode::ViewOnly
                    } else {
                        admitted.mode
                    };
                    peripherals
                        .start_pending_gamepad_after_approval(
                            out,
                            platform,
                            &mut snapshots,
                            effective,
                            &enforcer,
                        )
                        .await?;
                }
                if let Some(module) = policy_file_transfer {
                    let effective = if view_only || *policy.borrow() {
                        SessionMode::ViewOnly
                    } else {
                        admitted.mode
                    };
                    let state = effective_file_transfer_state(
                        &module,
                        effective,
                        &enforcer,
                        &snapshots,
                        session_id,
                        module_decision,
                    );
                    file_transfer_notices.observe_policy_decision(out, &module, state);
                }
                deadline_at = next_deadline_instant(&snapshots);
            }
            action = next_audit_failure(&mut audit_failures), if audit_failures.is_some() => {
                let now = unix_now();
                match action {
                    AuditFailClosedAction::KillTerminalSessions
                    | AuditFailClosedAction::ReleaseMicLeases => {
                        let module = if action == AuditFailClosedAction::KillTerminalSessions {
                            "terminal"
                        } else {
                            "media.mic"
                        };
                        let terminations = snapshots.audit_unavailable(module, now);
                        let end_session =
                            standalone_terminal_session_ended(admitted.mode, &terminations);
                        apply_terminations(
                            terminations,
                            session_id,
                            platform,
                            incoming,
                            out,
                            #[cfg(not(feature = "test-no-terminal"))]
                            terms,
                            &mut mic,
                            &mut pending_terminals,
                            files,
                            &mut pending_files,
                            &mut file_transfer_notices,
                            &mut peripherals,
                            &mut snapshots,
                        )
                        .await?;
                        if end_session {
                            return Ok(());
                        }
                        deadline_at = next_deadline_instant(&snapshots);
                    }
                    AuditFailClosedAction::EndFilesSessions => {
                        if let Some(files) = files {
                            files.close();
                        }
                    }
                }
            }
            _ = sleep_until_deadline(deadline_at), if deadline_at.is_some() => {
                let terminations = snapshots.tick(unix_now());
                let end_session =
                    standalone_terminal_session_ended(admitted.mode, &terminations);
                apply_terminations(
                    terminations,
                    session_id,
                    platform,
                    incoming,
                    out,
                    #[cfg(not(feature = "test-no-terminal"))]
                    terms,
                    &mut mic,
                    &mut pending_terminals,
                    files,
                    &mut pending_files,
                    &mut file_transfer_notices,
                    &mut peripherals,
                    &mut snapshots,
                )
                .await?;
                if end_session {
                    return Ok(());
                }
                deadline_at = next_deadline_instant(&snapshots);
            }
            changed = kick.changed(), if kickable => {
                // 发送端不在了：被控端服务正在结束，会话随之被取消
                if changed.is_err() {
                    kickable = false;
                    continue;
                }
                let reason = *kick.borrow_and_update();
                info!(session_id, ?reason, "the local user disconnected the controller");
                out.send(&HostMsg::Bye(reason))?;
                return Ok(());
            }
            event = platform.next_event(), if confirmed => {
                if let Some(reason) = platform.event(event).await? {
                    out.send(&HostMsg::Bye(reason))?;
                    return Ok(());
                }
            }
            e = writer.failed() => return Err(e),
            _ = watchdog.tick() => {
                if platform.video_stalled() {
                    bail!("the controller stopped acknowledging video");
                }
                if incoming.silent_for() > PEER_TIMEOUT {
                    bail!("the controller stopped responding");
                }
            }
        }
    }
    }.await;
    if let Err(e) = capture_approvals.revoke(out) {
        warn!(session_id, "can't withdraw capture approval at session end: {e}");
    }
    drop(waiting_mic);
    // Revoke input and clipboard before microphone release can suspend in the platform.
    platform.revoke_input();
    platform.revoke_clipboard();
    if let Err(e) = peripherals
        .end_session(out, platform, incoming, &mut snapshots, &mut mic)
        .await
    {
        warn!(session_id, "can't release peripherals at session end: {e:#}");
    }
    result
}

enum EnforcementRead {
    Signal(EnforcementSignal),
    Lagged(u64),
}

async fn next_enforcement_signal(
    receiver: &mut Option<tokio::sync::broadcast::Receiver<EnforcementSignal>>,
) -> EnforcementRead {
    loop {
        match receiver {
            Some(rx) => match rx.recv().await {
                Ok(signal) => return EnforcementRead::Signal(signal),
                Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                    return EnforcementRead::Lagged(skipped);
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                    *receiver = None;
                }
            },
            None => std::future::pending().await,
        }
    }
}

async fn next_audit_failure(
    receiver: &mut Option<tokio::sync::broadcast::Receiver<AuditFailClosedAction>>,
) -> AuditFailClosedAction {
    loop {
        match receiver {
            Some(rx) => match rx.recv().await {
                Ok(action) => return action,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                    *receiver = None;
                }
            },
            None => std::future::pending().await,
        }
    }
}

#[cfg(not(feature = "test-no-terminal"))]
async fn start_pending_terminal_requests(
    snapshots: &SnapshotSupervisor,
    out: &Outbox,
    terms: &mut Option<SessionTerms>,
    pending_terminals: &mut Vec<PendingTerminal>,
) {
    if !matches!(snapshots.decision("terminal"), Some(Decision::Allow { .. })) {
        return;
    }
    let pending = std::mem::take(pending_terminals);
    for entry in pending {
        send_approval_notice(
            out,
            "terminal",
            0,
            entry.terminal_id,
            entry.request_id,
            2,
            1,
        );
        match terms.as_mut() {
            Some(t) => t.handle(entry.open).await,
            None => super::terminal::unavailable(out, &entry.open),
        }
    }
}

mod mic_grant;
use mic_grant::{deny_mic_protection, start_pending_mic_after_approval};
mod peripheral;
use peripheral::PeripheralLifecycle;
use super::streams::MicArrival;
mod mic_protection;
pub use mic_protection::MicProtection;
use mic_protection::{MicSession, plain_mic_sink, wait_mic_turn};

mod clipboard_authority;
pub use clipboard_authority::ClipboardAuthority;
use clipboard_authority::start_pending_files_after_approval;

/// Maps a module-backed host request to its manifest module for the session
/// mode gate. Non-module core requests return `None`.
fn request_module(req: &Request) -> Option<&'static str> {
    match req {
        Request::Application(_) | Request::ResizeApplication { .. } => Some("app.remote"),
        Request::Clipboard(_) => Some("clipboard.text-image"),
        Request::ClipboardFiles(_) => Some("clipboard.files"),
        Request::Audio(_) => Some("media.audio"),
        Request::HostMute(_) => Some("session.host-mute"),
        Request::Annotate { .. } => Some("session.annotation"),
        Request::Mic(_) => Some("media.mic"),
        Request::Camera(_) | Request::CameraFrame { .. } => Some("media.camera"),
        Request::Privacy(_) => Some("display.privacy"),
        Request::Extend(_) | Request::OrientExtension(_) | Request::PositionExtension(_) => {
            Some("display.extension")
        }
        Request::VirtualDisplay(_) | Request::VirtualLayout(_) => Some("display.virtual"),
        #[cfg(not(feature = "test-no-terminal"))]
        Request::Terminal(_) => Some("terminal"),
        _ => None,
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct PendingTerminal {
    request_id: [u8; 16],
    terminal_id: u32,
    #[cfg(not(feature = "test-no-terminal"))]
    open: TermRequest,
}

/// A controller file offer waiting for M1 approval before it is placed on the
/// host clipboard.
struct PendingFiles {
    authority: ClipboardAuthority,
    request_id: [u8; 16],
    offer: crate::files::RemoteOffer,
}

#[derive(Default)]
struct ModuleApprovalNoticeState {
    last_state: Option<u8>,
    approval_generation: u16,
    /// State whose send failed and should be retried without suppressing it.
    pending_state: Option<u8>,
}

#[derive(Default)]
struct FileTransferNotices {
    files_manager: ModuleApprovalNoticeState,
    clipboard_files: ModuleApprovalNoticeState,
    initialized: bool,
}

/// Maps the host effective module decision to the file-transfer approval state:
/// 1 = upload allowed, 2 = upload not allowed, 0 = pending/unknown.
fn file_transfer_notice_state(decision: &Decision) -> u8 {
    match decision {
        Decision::Allow { constraints } if !constraints.read_only => 1,
        Decision::Allow { .. } | Decision::Deny { .. } => 2,
        Decision::Pending { .. } => 0,
    }
}

fn file_transfer_extension_id(module: &str) -> u16 {
    rete_module::manifest::catalog::extension_id(module).unwrap_or(match module {
        "files.manager" => 1003,
        "clipboard.files" => 11,
        _ => 0,
    })
}

/// Derives the effective file-transfer approval state from the same session
/// mode gate, snapshot and session-scoped decision a request uses.
fn effective_file_transfer_state(
    module: &str,
    effective_mode: SessionMode,
    enforcer: &SessionModeEnforcer,
    snapshots: &SnapshotSupervisor,
    session_id: u64,
    module_decision: &(dyn Fn(u64, &str) -> Decision + Sync),
) -> u8 {
    if !enforcer.module_allowed(module, effective_mode, None) {
        return 2;
    }
    if snapshots.blocked_reason(module).is_some() {
        return 2;
    }
    let decision = snapshots
        .decision(module)
        .cloned()
        .unwrap_or_else(|| module_decision(session_id, module));
    file_transfer_notice_state(&decision)
}

impl ModuleApprovalNoticeState {
    fn send(&mut self, out: &Outbox, module: &str, state: u8) {
        let Some(request_id) = file_transfer_request_id(module) else {
            return;
        };
        let mut approval_generation = self.approval_generation.wrapping_add(1);
        if approval_generation == 0 {
            approval_generation = 1;
        }
        let sent = out.send(&HostMsg::ApprovalNotice(
            rete_proto::session::ApprovalNotice {
                request_id,
                extension_id: file_transfer_extension_id(module),
                subsession_id: 0,
                approval_generation,
                terminal_id: 0,
                state,
            },
        ));
        if sent.is_ok() {
            self.approval_generation = approval_generation;
            self.last_state = Some(state);
            self.pending_state = None;
        } else {
            self.pending_state = Some(state);
        }
    }
}

impl FileTransferNotices {
    fn slot_mut(&mut self, module: &str) -> Option<&mut ModuleApprovalNoticeState> {
        match module {
            "files.manager" => Some(&mut self.files_manager),
            "clipboard.files" => Some(&mut self.clipboard_files),
            _ => None,
        }
    }

    /// Sends the initial notice pair from the host effective module decisions.
    fn start(
        &mut self,
        out: &Outbox,
        session_id: u64,
        effective_mode: SessionMode,
        enforcer: &SessionModeEnforcer,
        snapshots: &SnapshotSupervisor,
        module_decision: &(dyn Fn(u64, &str) -> Decision + Sync),
    ) {
        for module in ["files.manager", "clipboard.files"] {
            let state = effective_file_transfer_state(
                module,
                effective_mode,
                enforcer,
                snapshots,
                session_id,
                module_decision,
            );
            if let Some(slot) = self.slot_mut(module) {
                slot.send(out, module, state);
            }
        }
        self.initialized = true;
    }

    fn publish(&mut self, out: &Outbox, module: &str, state: u8) {
        if !self.initialized {
            return;
        }
        let Some(slot) = self.slot_mut(module) else {
            return;
        };
        if slot.last_state == Some(state) {
            slot.pending_state = None;
            return;
        }
        slot.send(out, module, state);
    }

    /// Recomputes both notices after an effective session mode change.
    fn refresh(
        &mut self,
        out: &Outbox,
        effective_mode: SessionMode,
        enforcer: &SessionModeEnforcer,
        snapshots: &SnapshotSupervisor,
        session_id: u64,
        module_decision: &(dyn Fn(u64, &str) -> Decision + Sync),
    ) {
        for module in ["files.manager", "clipboard.files"] {
            let state = effective_file_transfer_state(
                module,
                effective_mode,
                enforcer,
                snapshots,
                session_id,
                module_decision,
            );
            self.publish(out, module, state);
        }
    }

    /// Retries a notice whose previous send failed because the queue was full.
    fn retry_pending(&mut self, out: &Outbox) {
        if !self.initialized {
            return;
        }
        for module in ["files.manager", "clipboard.files"] {
            let Some(slot) = self.slot_mut(module) else {
                continue;
            };
            let Some(state) = slot.pending_state else {
                continue;
            };
            if slot.last_state == Some(state) {
                slot.pending_state = None;
                continue;
            }
            slot.send(out, module, state);
        }
    }

    /// Applies the effective state derived for a live verified PolicyDecision signal.
    fn observe_policy_decision(&mut self, out: &Outbox, module: &str, state: u8) {
        self.publish(out, module, state);
    }

    /// Revokes upload approval after a snapshot termination of the module.
    fn terminate(&mut self, out: &Outbox, module: &str) {
        self.publish(out, module, 2);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ActiveCaptureApproval {
    display: u8,
    revision: u32,
    surface: u32,
}

/// Issues and withdraws host screen-capture approvals on the existing
/// approval-notice channel. Nothing is issued until the platform reports an
/// approved surface, and every surface change or withdrawal emits a fresh
/// revoke/approve pair so clients discard previous frames.
///
/// Each notice allocates a fresh monotonic 64-bit cycle carried in the
/// `RETE-CAP` `request_id`, so each grant or revoke is its own terminal
/// approval transaction and no identity wraps or repeats.
#[derive(Default)]
struct CaptureApprovalNotices {
    surface: u32,
    generation: u16,
    cycle: u64,
    active: Option<ActiveCaptureApproval>,
}

impl CaptureApprovalNotices {
    fn next_cycle(&mut self) -> Result<u64> {
        let Some(next) = self.cycle.checked_add(1) else {
            bail!("capture approval cycle counter exhausted");
        };
        self.cycle = next;
        Ok(next)
    }

    /// Non-zero witness generation. The per-notice request_id cycle is the
    /// unique identity, so the u16 wire field saturates instead of wrapping
    /// back to an earlier value.
    fn next_generation(&mut self) -> u16 {
        self.generation = self.generation.saturating_add(1).max(1);
        self.generation
    }

    fn next_surface(&mut self) -> u32 {
        self.surface = self.surface.saturating_add(1).max(1);
        self.surface
    }

    fn send(&mut self, out: &Outbox, display: u8, surface: u32, approved: bool) -> Result<()> {
        let cycle = self.next_cycle()?;
        let grant = self.next_generation();
        let notice = rete_proto::capability::CaptureApprovalNotice::new(
            cycle, display, surface, grant, approved,
        );
        out.send(&HostMsg::ApprovalNotice(notice.into_approval_notice()))?;
        Ok(())
    }

    fn sync(&mut self, out: &Outbox, target: Option<(u8, u32)>) -> Result<()> {
        let unchanged = match (self.active, target) {
            (Some(active), Some((display, revision))) => {
                active.display == display && active.revision == revision
            }
            (None, None) => true,
            _ => false,
        };
        if unchanged {
            return Ok(());
        }
        if let Some(active) = self.active.take() {
            self.send(out, active.display, active.surface, false)?;
        }
        if let Some((display, revision)) = target {
            let surface = self.next_surface();
            self.send(out, display, surface, true)?;
            self.active = Some(ActiveCaptureApproval {
                display,
                revision,
                surface,
            });
        }
        Ok(())
    }

    fn revoke(&mut self, out: &Outbox) -> Result<()> {
        if let Some(active) = self.active.take() {
            self.send(out, active.display, active.surface, false)?;
        }
        Ok(())
    }
}

async fn sleep_until_deadline(deadline: Option<tokio::time::Instant>) {
    match deadline {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

fn next_deadline_instant(snapshots: &SnapshotSupervisor) -> Option<tokio::time::Instant> {
    snapshots.next_deadline().map(|timestamp| {
        let remaining = timestamp.saturating_sub(unix_now());
        tokio::time::Instant::now() + Duration::from_secs(remaining)
    })
}

fn send_module_refusal(
    out: &Outbox,
    module: &str,
    subsession_id: u32,
    terminal_id: u32,
    reason: ReasonCode,
) {
    if let Some(extension_id) = module_extension_id(module) {
        let _ = out.send(&HostMsg::ModuleRefusal(ModuleRefusal {
            extension_id,
            subsession_id,
            terminal_id,
            reason: reason.as_u8(),
        }));
    }
}

fn fresh_request_id() -> [u8; 16] {
    loop {
        let id: [u8; 16] = rand::random();
        if id != [0; 16] {
            return id;
        }
    }
}

fn send_approval_notice(
    out: &Outbox,
    module: &str,
    subsession_id: u32,
    terminal_id: u32,
    request_id: [u8; 16],
    approval_generation: u16,
    state: u8,
) {
    if let Some(extension_id) = module_extension_id(module) {
        let _ = out.send(&HostMsg::ApprovalNotice(
            rete_proto::session::ApprovalNotice {
                request_id,
                extension_id,
                subsession_id,
                approval_generation,
                terminal_id,
                state,
            },
        ));
    }
}

/// Delivers a detailed deny that did not come from a snapshot exception
/// (a non-policy `Decision::Deny` frozen at standalone terminal session start)
/// and terminates the session's terminals.
async fn refuse_standalone_terminal<P: Platform>(
    session_id: u64,
    platform: &mut P,
    out: &Outbox,
    #[cfg(not(feature = "test-no-terminal"))] terms: &mut Option<SessionTerms>,
    reason: ReasonCode,
) -> Result<()> {
    #[cfg(not(feature = "test-no-terminal"))]
    let terminal_refused = if let Some(terms) = terms.as_mut() {
        let mut refused = false;
        for id in terms.terminate_all() {
            send_module_refusal(out, "terminal", 0, id, reason);
            refused = true;
        }
        refused
    } else {
        false
    };
    #[cfg(feature = "test-no-terminal")]
    let terminal_refused = false;
    if !terminal_refused {
        send_module_refusal(out, "terminal", 0, 0, reason);
    }
    if let Err(e) = platform.module_terminated("terminal", reason).await {
        warn!(
            session_id,
            "module termination hook failed; keeping core session alive: {e:#}"
        );
    }
    Ok(())
}

/// Returns whether a snapshot termination ends the whole session.
///
/// A `SessionMode::Terminal` standalone session exists only for the `terminal`
/// module (PRD-2 section 8 standalone-mode diagram): once a snapshot exception
/// terminates that module there is no other module left, so the host closes
/// the session after delivering the detailed `ModuleRefusal`. Other session
/// modes keep the core session running (PRD-1 section 6).
fn standalone_terminal_session_ended(
    mode: SessionMode,
    terminations: &[SubsessionTermination],
) -> bool {
    mode == SessionMode::Terminal
        && terminations.iter().any(|termination| {
            termination.key.module == "terminal" && termination.outcome.terminate_subsession
        })
}

/// Generates the frozen 16-byte random session audit identifier.
fn random_session_audit_id() -> [u8; 16] {
    loop {
        let id: [u8; 16] = rand::random();
        if id != [0u8; 16] {
            return id;
        }
    }
}

async fn apply_terminations<P: Platform>(
    terminations: Vec<SubsessionTermination>,
    session_id: u64,
    platform: &mut P,
    incoming: &ControllerReceiver,
    out: &Outbox,
    #[cfg(not(feature = "test-no-terminal"))] terms: &mut Option<SessionTerms>,
    mic: &mut MicSession,
    pending_terminals: &mut Vec<PendingTerminal>,
    files: Option<&crate::files::Files>,
    pending_files: &mut Option<PendingFiles>,
    file_transfer_notices: &mut FileTransferNotices,
    peripherals: &mut PeripheralLifecycle,
    snapshots: &mut SnapshotSupervisor,
) -> Result<()> {
    for termination in terminations {
        let module = termination.key.module.as_str();
        let reason = termination.refusal_reason;
        if let Some(error) = &termination.audit_error {
            warn!(
                session_id,
                module,
                %error,
                "snapshot audit persistence failed; applying fail-closed reason"
            );
        }
        if module == "terminal" {
            #[cfg(not(feature = "test-no-terminal"))]
            let terminal_refused = if let Some(terms) = terms.as_mut() {
                let mut refused = false;
                for id in terms.terminate_all() {
                    send_module_refusal(out, "terminal", termination.key.subsession_id, id, reason);
                    refused = true;
                }
                refused
            } else {
                false
            };
            #[cfg(feature = "test-no-terminal")]
            let terminal_refused = false;
            let mut terminal_refused = terminal_refused;
            let notice_state = if termination.exception == SnapshotExceptionKind::ApprovalExpired {
                3
            } else {
                2
            };
            let extension_id =
                rete_module::manifest::catalog::extension_id("terminal").unwrap_or(0);
            for pending in pending_terminals.drain(..) {
                let _ = out.send(&HostMsg::ApprovalNotice(
                    rete_proto::session::ApprovalNotice {
                        request_id: pending.request_id,
                        extension_id,
                        subsession_id: termination.key.subsession_id,
                        approval_generation: 2,
                        terminal_id: pending.terminal_id,
                        state: notice_state,
                    },
                ));
                send_module_refusal(
                    out,
                    "terminal",
                    termination.key.subsession_id,
                    pending.terminal_id,
                    reason,
                );
                terminal_refused = true;
            }
            if !terminal_refused {
                send_module_refusal(out, "terminal", termination.key.subsession_id, 0, reason);
            }
        } else {
            if module == "media.mic" {
                let notice_state =
                    if termination.exception == SnapshotExceptionKind::ApprovalExpired {
                        crate::peripheral::APPROVAL_STATE_EXPIRED
                    } else {
                        crate::peripheral::APPROVAL_STATE_DENIED
                    };
                if let Some(request_id) = mic.pending.take() {
                    let generation = mic
                        .notice
                        .and_then(|(notice_id, generation)| {
                            (notice_id == request_id).then_some(generation)
                        })
                        .map(crate::peripheral::next_generation)
                        .unwrap_or(2);
                    mic.send_approval(
                        out,
                        termination.key.subsession_id,
                        request_id,
                        generation,
                        notice_state,
                    );
                    mic.notice = None;
                } else if let Some((request_id, generation)) = mic.notice.take() {
                    mic.send_approval(
                        out,
                        termination.key.subsession_id,
                        request_id,
                        crate::peripheral::next_generation(generation),
                        notice_state,
                    );
                }
            }
            if module == "media.camera" {
                let notice_state =
                    if termination.exception == SnapshotExceptionKind::ApprovalExpired {
                        crate::peripheral::APPROVAL_STATE_EXPIRED
                    } else {
                        crate::peripheral::APPROVAL_STATE_DENIED
                    };
                if let Err(e) = peripherals
                    .terminate_camera(out, platform, snapshots, notice_state)
                    .await
                {
                    warn!(session_id, "can't release camera after termination: {e:#}");
                }
            }
            if module == "input.gamepad" {
                let notice_state =
                    if termination.exception == SnapshotExceptionKind::ApprovalExpired {
                        crate::peripheral::APPROVAL_STATE_EXPIRED
                    } else {
                        crate::peripheral::APPROVAL_STATE_DENIED
                    };
                if let Err(e) = peripherals
                    .terminate_gamepad(out, platform, snapshots, notice_state)
                    .await
                {
                    warn!(session_id, "can't release gamepad after termination: {e:#}");
                }
            }
            if module == "clipboard.files" {
                if let Some(pending) = pending_files.take() {
                    let notice_state =
                        if termination.exception == SnapshotExceptionKind::ApprovalExpired {
                            3
                        } else {
                            2
                        };
                    send_approval_notice(
                        out,
                        "clipboard.files",
                        termination.key.subsession_id,
                        0,
                        pending.request_id,
                        2,
                        notice_state,
                    );
                    pending.offer.ready();
                }
                // Withdraw offers and stop in-flight transfers for the denied module.
                if let Some(files) = files {
                    files.set_paused(true);
                }
            }
            if module == "files.manager" || module == "clipboard.files" {
                file_transfer_notices.terminate(out, module);
            }
            send_module_refusal(out, module, termination.key.subsession_id, 0, reason);
        }
        if module == "media.mic"
            && let Err(e) = mic.stop(platform, incoming).await
        {
            warn!(session_id, "can't release microphone after snapshot exception: {e:#}");
        }
        if let Err(e) = platform.module_terminated(module, reason).await {
            warn!(
                session_id,
                module, "module termination hook failed; keeping core session alive: {e:#}"
            );
        }
        warn!(
            session_id,
            module,
            exception = ?termination.exception,
            reason = ?termination.audit.reason,
            "snapshot exception terminated a module subsession"
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::queue::{self, LaneReceiver};
    use crate::host::streams::{Express, request};
    use crate::tasks::OwnedTask;
    use rete_proto::framing;
    use rete_proto::session::{
        Codec, ControllerDatagram, ControllerMsg, MAX_CLIPBOARD_TEXT, MouseButton,
    };
    use std::sync::{Arc, Mutex};
    use tokio::sync::oneshot;

    #[cfg(not(feature = "test-no-terminal"))]
    use crate::host::terminal::{Pty, PtyControl, Shells, SpawnError};
    #[cfg(not(feature = "test-no-terminal"))]
    use rete_proto::terminal::{Resume, TermEvent, TermSize};
    #[cfg(not(feature = "test-no-terminal"))]
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    /// 平台那边发生了什么
    #[derive(Debug, Clone, PartialEq)]
    enum Call {
        Confirmed,
        Start(Start),
        Request(Request),
        Event(u32),
        Ack(u32, u64),
        Started,
        Mic(Vec<u8>),
        Prewarm,
        ModuleTerminated(String, ReasonCode),
    }

    include!("session/clipboard_authority_tests.rs");
    include!("session/input_shutdown_tests.rs");
    include!("session/mic_protection_tests.rs");
    include!("session/mic_receive_tests.rs");

    impl Log {
        fn push(&self, c: Call) {
            self.0.lock().unwrap().push(c);
        }
        fn take(&self) -> Vec<Call> {
            std::mem::take(&mut self.0.lock().unwrap())
        }
        fn snapshot(&self) -> Vec<Call> {
            self.0.lock().unwrap().clone()
        }
    }

    struct Fake {
        log: Log,
        events: mpsc::Receiver<u32>,
        trace_prewarm: bool,
        fail_module_terminated: bool,
        arbiter: Option<Arc<ExclusiveModuleArbiter>>,
        mic_release_observed: Arc<Mutex<Vec<bool>>>,
        mic_protection: Arc<Mutex<MicProtection>>,
        mic_open_failure: Arc<Mutex<Option<ReasonCode>>>,
        protection_during_open: Arc<Mutex<Option<MicProtection>>>,
        capture_target: Arc<Mutex<Option<(u8, u32)>>>,
        view_only: bool,
        camera_occupancy: Arc<Mutex<PeripheralOccupancy>>,
        gamepad_occupancy: Arc<Mutex<PeripheralOccupancy>>,
        privacy_revokes: Arc<Mutex<bool>>,
    }

    impl Acks for Log {
        fn ack(&self, stream: u8, seq: u32, arrived: u64) {
            assert_eq!(stream, 0);
            self.push(Call::Ack(seq, arrived));
        }
    }

    impl MicSink for Log {
        fn packet(&self, packet: Vec<u8>) {
            self.push(Call::Mic(packet));
        }
    }

    impl Platform for Fake {
        fn clipboard_authority(&mut self) -> ClipboardAuthority {
            self.log.clipboard_authority()
        }

        fn revoke_input(&mut self) {
            self.log.revoke_input();
        }

        fn revoke_clipboard(&mut self) {
            self.log.revoke_clipboard();
        }

        type Event = Option<u32>;
        fn acks(&self) -> Arc<dyn Acks> {
            Arc::new(self.log.clone())
        }
        fn mic_protection(&self) -> MicProtection {
            *self.mic_protection.lock().unwrap()
        }
        fn mic_open_failure_reason(&self) -> Option<ReasonCode> {
            *self.mic_open_failure.lock().unwrap()
        }
        async fn start_mic(&mut self, expected: MicProtection) -> Result<bool> {
            if !expected.permits(self.mic_protection()) {
                return Ok(false);
            }
            if self.mic_open_failure.lock().unwrap().is_some() {
                return Ok(false);
            }
            self.request(Request::Mic(true)).await?;
            Ok(true)
        }
        fn mic_protection_reader(&self) -> Option<Arc<dyn Fn() -> MicProtection + Send + Sync>> {
            let state = self.mic_protection.clone();
            Some(Arc::new(move || *state.lock().unwrap()))
        }
        fn mic(&self) -> Option<Arc<dyn MicSink>> {
            Some(Arc::new(self.log.clone()))
        }
        fn confirmed(&mut self) {
            self.log.push(Call::Confirmed);
        }
        async fn prewarm(&mut self, _admitted: &Admitted) {
            if self.trace_prewarm {
                self.log.push(Call::Prewarm);
            }
        }
        async fn start(&mut self, start: Start) -> Result<()> {
            self.log.push(Call::Start(start));
            Ok(())
        }
        fn capture_approval_target(&self) -> Option<(u8, u32)> {
            if self.view_only {
                None
            } else {
                *self.capture_target.lock().unwrap()
            }
        }
        fn peripheral_occupancy(&self, module: &str) -> PeripheralOccupancy {
            match module {
                "media.camera" => *self.camera_occupancy.lock().unwrap(),
                "input.gamepad" => *self.gamepad_occupancy.lock().unwrap(),
                _ => PeripheralOccupancy::Free,
            }
        }
        fn privacy_revokes_peripherals(&self) -> bool {
            *self.privacy_revokes.lock().unwrap()
        }
        async fn request(&mut self, req: Request) -> Result<()> {
            if let Request::ViewOnly(on) = &req {
                self.view_only = *on;
            }
            match &req {
                Request::Camera(0) => {
                    *self.camera_occupancy.lock().unwrap() = PeripheralOccupancy::Free;
                }
                Request::Camera(_) => {
                    let mut occupancy = self.camera_occupancy.lock().unwrap();
                    if *occupancy == PeripheralOccupancy::Free {
                        *occupancy = PeripheralOccupancy::InUse;
                    }
                }
                Request::Input(events) => {
                    let gamepad_state = events
                        .iter()
                        .any(|event| matches!(event, InputEvent::Gamepad { .. }));
                    let gamepad_removed = events
                        .iter()
                        .any(|event| matches!(event, InputEvent::GamepadRemoved { .. }));
                    if gamepad_state {
                        *self.gamepad_occupancy.lock().unwrap() = PeripheralOccupancy::InUse;
                    }
                    if events
                        .iter()
                        .any(|event| matches!(event, InputEvent::ReleaseAll))
                        || (gamepad_removed && !gamepad_state)
                    {
                        *self.gamepad_occupancy.lock().unwrap() = PeripheralOccupancy::Free;
                    }
                }
                Request::ViewOnly(true) => {
                    *self.camera_occupancy.lock().unwrap() = PeripheralOccupancy::Free;
                    *self.gamepad_occupancy.lock().unwrap() = PeripheralOccupancy::Free;
                }
                _ => {}
            }
            if let Some(arbiter) = &self.arbiter
                && matches!(req, Request::Mic(false) | Request::ViewOnly(true))
            {
                self.mic_release_observed
                    .lock()
                    .unwrap()
                    .push(arbiter.holder("media.mic").is_some());
            }
            if matches!(req, Request::Mic(false)) {
                self.log.delay_release().await?;
            }
            if matches!(req, Request::Mic(true)) {
                let replacement = self.protection_during_open.lock().unwrap().take();
                if let Some(replacement) = replacement {
                    tokio::task::yield_now().await;
                    *self.mic_protection.lock().unwrap() = replacement;
                }
            }
            self.log.push(Call::Request(req));
            Ok(())
        }
        async fn next_event(&mut self) -> Option<u32> {
            self.events.recv().await
        }
        async fn event(&mut self, e: Option<u32>) -> Result<Option<ByeReason>> {
            match e {
                Some(e) => self.log.push(Call::Event(e)),
                None => return Ok(Some(ByeReason::Kicked)),
            }
            Ok(None)
        }
        async fn module_terminated(&mut self, module: &str, reason: ReasonCode) -> Result<()> {
            self.log
                .push(Call::ModuleTerminated(module.to_owned(), reason));
            if self.fail_module_terminated {
                bail!("module termination hook failed");
            }
            Ok(())
        }
        async fn stop(self) {}
    }

    /// 一个跑着的会话：往里发控制端的消息、踢人，看平台和控制端收到了什么
    struct Harness {
        log: Log,
        session_id: u64,
        to_host: mpsc::Sender<Request>,
        /// 读任务自己处理的事（Ping、确认）在这里处理，和真的读任务一样
        express: Express,
        /// 回了哪些 Pong
        pongs: Arc<Mutex<Vec<u64>>>,
        /// 控制端的确认（`None`：已经确认了）
        confirm: Option<oneshot::Sender<()>>,
        events: mpsc::Sender<u32>,
        kick: watch::Sender<ByeReason>,
        policy: watch::Sender<bool>,
        control: LaneReceiver,
        mic_release_observed: Arc<Mutex<Vec<bool>>>,
        mic_protection: Arc<Mutex<MicProtection>>,
        mic_open_failure: Arc<Mutex<Option<ReasonCode>>>,
        protection_during_open: Arc<Mutex<Option<MicProtection>>>,
        capture_target: Arc<Mutex<Option<(u8, u32)>>>,
        camera_occupancy: Arc<Mutex<PeripheralOccupancy>>,
        gamepad_occupancy: Arc<Mutex<PeripheralOccupancy>>,
        privacy_revokes: Arc<Mutex<bool>>,
        task: tokio::task::JoinHandle<Result<()>>,
    }

    fn admitted(admission: Admission) -> Admitted {
        Admitted {
            key: [1; 32],
            name: "ctl".into(),
            os: "test".into(),
            safety: "000-000".into(),
            admission,
            settings: QualitySettings::default(),
            audio: true,
            view: Vec::new(),
            privacy: false,
            mode: Default::default(),
            extension_position: None,
        }
    }

    /// 控制端一开始就确认了的会话（真的控制端收到决定马上确认）
    fn session(admission: Admission) -> Harness {
        let mut h = unconfirmed(admission);
        h.confirm();
        h
    }

    /// 还没确认的会话（[`Harness::confirm`]）
    fn unconfirmed(admission: Admission) -> Harness {
        with_intro(admitted(admission))
    }

    fn with_intro(intro: Admitted) -> Harness {
        with_intro_options(intro, false)
    }

    #[cfg(not(feature = "test-no-terminal"))]
    type TestTermHost = Option<Arc<TermHost>>;
    #[cfg(feature = "test-no-terminal")]
    type TestTermHost = Option<()>;

    fn with_intro_options(intro: Admitted, trace_prewarm: bool) -> Harness {
        with_enforcement(
            intro,
            trace_prewarm,
            Arc::new(
                |_, _| Decision::allow(rete_module::constraints::Constraints::unconstrained()),
            ),
            None,
            None,
        )
    }

    fn with_enforcement(
        intro: Admitted,
        trace_prewarm: bool,
        module_decision: Arc<dyn Fn(u64, &str) -> Decision + Send + Sync>,
        enforcement: Option<Arc<EnforcementHub>>,
        terminal_host: TestTermHost,
    ) -> Harness {
        with_enforcement_impl(
            intro,
            trace_prewarm,
            module_decision,
            enforcement,
            terminal_host,
            false,
        )
    }

    fn with_enforcement_impl(
        intro: Admitted,
        trace_prewarm: bool,
        module_decision: Arc<dyn Fn(u64, &str) -> Decision + Send + Sync>,
        enforcement: Option<Arc<EnforcementHub>>,
        terminal_host: TestTermHost,
        fail_module_terminated: bool,
    ) -> Harness {
        with_enforcement_impl_session(
            7,
            intro,
            trace_prewarm,
            module_decision,
            enforcement,
            terminal_host,
            fail_module_terminated,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn with_enforcement_impl_session(
        session_id: u64,
        intro: Admitted,
        trace_prewarm: bool,
        module_decision: Arc<dyn Fn(u64, &str) -> Decision + Send + Sync>,
        enforcement: Option<Arc<EnforcementHub>>,
        terminal_host: TestTermHost,
        fail_module_terminated: bool,
    ) -> Harness {
        let log = Log::default();
        let (to_host, control_in) = mpsc::channel(16);
        let (events_tx, events) = mpsc::channel(16);
        let (kick, mut kick_rx) = watch::channel(ByeReason::Kicked);
        let (policy, policy_rx) = watch::channel(false);
        let (confirm_tx, confirm_rx) = oneshot::channel();
        let (out, control, _bulk) = queue::channel();
        let pongs = Arc::new(Mutex::new(Vec::new()));
        let p = pongs.clone();
        let express = Express::new(move |t| p.lock().unwrap().push(t));
        let arbiter = enforcement.as_ref().map(|hub| hub.exclusive_arbiter());
        if let Some(arbiter) = &arbiter {
            express.set_exclusive_arbiter(arbiter.clone());
        }
        let mic_release_observed = Arc::new(Mutex::new(Vec::new()));
        let mic_protection = Arc::new(Mutex::new(MicProtection::Plain));
        let mic_open_failure = Arc::new(Mutex::new(None));
        let protection_during_open = Arc::new(Mutex::new(None));
        let capture_target = Arc::new(Mutex::new(None));
        let camera_occupancy = Arc::new(Mutex::new(PeripheralOccupancy::Free));
        let gamepad_occupancy = Arc::new(Mutex::new(PeripheralOccupancy::Free));
        let privacy_revokes = Arc::new(Mutex::new(false));
        let mut incoming =
            ControllerReceiver::new(control_in, mpsc::channel(1).1, confirm_rx, express.clone());
        let mut platform = Fake {
            log: log.clone(),
            events,
            trace_prewarm,
            fail_module_terminated,
            arbiter,
            mic_release_observed: mic_release_observed.clone(),
            mic_protection: mic_protection.clone(),
            mic_open_failure: mic_open_failure.clone(),
            protection_during_open: protection_during_open.clone(),
            capture_target: capture_target.clone(),
            view_only: false,
            camera_occupancy: camera_occupancy.clone(),
            gamepad_occupancy: gamepad_occupancy.clone(),
            privacy_revokes: privacy_revokes.clone(),
        };
        incoming.set_mic_protection_reader(platform.mic_protection_reader());
        let started_log = log.clone();
        let started = move || started_log.push(Call::Started);
        let task = tokio::spawn(async move {
            let _bulk = _bulk;
            let mut writer = Writer(OwnedTask(tokio::spawn(std::future::pending())));
            let decision = move |sid: u64, module: &str| module_decision(sid, module);
            #[cfg(not(feature = "test-no-terminal"))]
            let mut terms =
                terminal_host.map(|host| host.session(intro.key, session_id, out.clone()));
            #[cfg(feature = "test-no-terminal")]
            let _ = terminal_host;
            drive(
                session_id,
                &intro,
                &mut platform,
                &out,
                &mut incoming,
                policy_rx,
                None,
                &mut kick_rx,
                &mut writer,
                #[cfg(not(feature = "test-no-terminal"))]
                &mut terms,
                &started,
                &decision,
                enforcement,
            )
            .await
        });
        Harness {
            log,
            session_id,
            to_host,
            express,
            pongs,
            confirm: Some(confirm_tx),
            events: events_tx,
            kick,
            policy,
            control,
            mic_release_observed,
            mic_protection,
            mic_open_failure,
            protection_during_open,
            capture_target,
            camera_occupancy,
            gamepad_occupancy,
            privacy_revokes,
            task,
        }
    }

    impl Harness {
        /// 控制端的确认到了（读任务解开了控制通道上的第一帧）
        fn confirm(&mut self) {
            let _ = self.confirm.take().unwrap().send(());
        }

        /// 和真的读任务一样：控制通道上的消息换成请求交给会话
        async fn send(&self, m: ControllerMsg) {
            self.express.received_control(self.session_id, &m);
            if let Some(r) = request(m) {
                self.to_host.send(r).await.unwrap();
            }
        }

        /// 控制数据报（Ping、确认）：读任务就地处理
        fn datagram(&self, m: ControllerDatagram) {
            self.express.datagram(m);
        }

        /// 让会话把手里的消息处理完
        async fn settle(&self) {
            for _ in 0..20 {
                tokio::task::yield_now().await;
            }
        }

        /// Waits for the standalone session loop to terminate and asserts it
        /// ended without an error.
        async fn ended_ok(&mut self) {
            let result = tokio::time::timeout(Duration::from_secs(2), &mut self.task)
                .await
                .expect("standalone session did not terminate")
                .expect("session task panicked");
            assert!(
                result.is_ok(),
                "standalone session ended with error: {result:?}"
            );
        }

        /// 控制端收到的
        async fn received(&mut self) -> Vec<HostMsg> {
            self.settle().await;
            std::iter::from_fn(|| self.control.try_recv())
                .map(|b| framing::decode_known(&b[framing::PREFIX..]).unwrap())
                .collect()
        }

        fn set_capture_target(&self, target: Option<(u8, u32)>) {
            *self.capture_target.lock().unwrap() = target;
        }

        fn set_mic_open_failure(&self, reason: Option<ReasonCode>) {
            *self.mic_open_failure.lock().unwrap() = reason;
        }

        fn set_camera_occupancy(&self, occupancy: PeripheralOccupancy) {
            *self.camera_occupancy.lock().unwrap() = occupancy;
        }

        fn set_gamepad_occupancy(&self, occupancy: PeripheralOccupancy) {
            *self.gamepad_occupancy.lock().unwrap() = occupancy;
        }

        fn set_privacy_revokes(&self, revokes: bool) {
            *self.privacy_revokes.lock().unwrap() = revokes;
        }

        async fn wake(&self) {
            self.events.send(0).await.unwrap();
        }

        /// Collects messages until `done` accepts everything received so far.
        async fn collect_until(
            &mut self,
            mut done: impl FnMut(&[HostMsg]) -> bool,
        ) -> Vec<HostMsg> {
            let mut all = Vec::new();
            for _ in 0..500 {
                all.extend(self.received().await);
                if done(&all) {
                    return all;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            panic!("didn't get the expected messages: {all:?}");
        }

        /// `f`를 만족하는 메시지를 받을 때까지 기다리고, 그동안 받은 것을 모두 돌려준다.
        ///
        /// `settle`의 고정된 양보 횟수만으로는 부족하다: 터미널 열기는 블로킹
        /// 스레드에서 셸을 여는 일을 기다리므로 CI 부하가 높으면 몇 번의
        /// 양보보다 훨씬 오래 걸릴 수 있다.
        async fn until(&mut self, f: impl Fn(&HostMsg) -> bool) -> Vec<HostMsg> {
            let mut all = Vec::new();
            for _ in 0..500 {
                all.extend(self.received().await);
                if all.iter().any(&f) {
                    return all;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            panic!("didn't get the expected message: {all:?}");
        }
    }

    /// 从记录里拿掉 `c`（和别的谁先谁后不一定的），没有就失败
    fn remove(log: &mut Vec<Call>, c: Call) {
        let i = log
            .iter()
            .position(|x| *x == c)
            .unwrap_or_else(|| panic!("{c:?} not in {log:?}"));
        log.remove(i);
    }

    fn click() -> Vec<InputEvent> {
        vec![InputEvent::MouseButton {
            button: MouseButton::Left,
            down: true,
        }]
    }

    fn fast() -> QualitySettings {
        QualitySettings {
            fps: 250,
            codec: Codec::AV1,
            ..QualitySettings::default()
        }
    }

    #[tokio::test]
    async fn device_action_runs_once_only_after_confirmation_and_never_starts_a_desktop() {
        use crate::controller::{FromHost, establish};
        use crate::lanes::{Router, open_lane};
        use crate::secure::{Identity, InitiatorParams, controller_intro, initiate};
        use rete_proto::SessionLane;
        use rete_proto::handshake::PublicKey;

        struct Paired(Identity, PublicKey);
        impl Gate for Paired {
            fn identity(&self) -> Identity {
                self.0.clone()
            }
            fn is_known(&self, key: &PublicKey) -> bool {
                *key == self.1
            }
        }

        let me = Identity::generate();
        let gate = Paired(Identity::generate(), *me.public());
        let mut intro =
            controller_intro("phone", "Android", Default::default(), false, vec![], false);
        intro.mode = SessionMode::DeviceAction(DeviceAction::Shutdown);
        let (initiator, init) = initiate(InitiatorParams {
            code: 123456,
            me: &me,
            host_key: Some(*gate.0.public()),
            pairing: None,
            intro: &intro,
        })
        .unwrap();
        let (client, host) = crate::tests::quic_pair().await;
        let (client_router, _c) = Router::start(&client);
        let (router, _h) = Router::start(&host);
        let (kick, _) = watch::channel(ByeReason::Kicked);
        let incoming = |session_id| Incoming {
            conn: host.clone(),
            router: router.clone(),
            session_id,
            init: init.clone(),
            code: 123456,
            peer: rete_proto::signal::Peer {
                name: "phone".into(),
                ip: "127.0.0.1".parse().unwrap(),
            },
            kick: kick.subscribe(),
            direct: None,
            file_limit: None,
        };
        let mut calls = Vec::new();
        let mut handle = |_: &Admitted, action| {
            calls.push(action);
            std::future::ready(DeviceActionStatus::Accepted)
        };
        let desktop = |_: &Admitted, _: Senders| -> Fake { panic!("started a desktop") };
        let controller = async {
            let mut link = establish(&client_router, &client, 1, initiator)
                .await
                .unwrap();
            assert!(matches!(
                link.receiver.recv().await.unwrap(),
                FromHost::Control(HostMsg::DeviceAction(DeviceActionStatus::Accepted))
            ));
        };
        let (result, ()) = tokio::join!(
            serve(incoming(1), &gate, 1, 1, &mut handle, desktop),
            controller
        );
        result.unwrap();

        // 重放相同的握手首包，但拿不出本次的确认。不得再次执行。
        let mut stream = open_lane(&client, 2, SessionLane::Control).await.unwrap();
        stream.write_all(&framing::frame(&[0; 40])).await.unwrap();
        assert!(
            serve(incoming(2), &gate, 1, 1, handle, desktop)
                .await
                .is_err()
        );
        assert_eq!(calls, [DeviceAction::Shutdown]);
    }

    /// P7 미확인 핸드셰이크: 호스트 전체 동시 8개. 핸드셰이크 시작에 자리를 잡고 9번째는 거부하며,
    /// Confirm을 받으면 자리를 돌려준다.
    #[tokio::test]
    async fn unconfirmed_handshakes_are_capped_at_eight_and_confirm_releases_a_slot() {
        use crate::Problem;
        use crate::controller::establish;
        use crate::host::limits::{HostLimits, MAX_UNCONFIRMED_HANDSHAKES};
        use crate::host::streams::HostStreams;
        use crate::lanes::Router;
        use crate::secure::{Identity, InitiatorParams, controller_intro, initiate};
        use rete_proto::handshake::PublicKey;

        struct Limited {
            me: Identity,
            limits: Arc<HostLimits>,
        }
        impl Gate for Limited {
            fn identity(&self) -> Identity {
                self.me.clone()
            }
            fn is_known(&self, _: &PublicKey) -> bool {
                true
            }
            fn limits(&self) -> Option<&Arc<HostLimits>> {
                Some(&self.limits)
            }
        }

        let host_me = Identity::generate();
        let limits = Arc::new(HostLimits::new());
        let gate = Limited {
            me: host_me.clone(),
            limits: limits.clone(),
        };
        let intro = controller_intro("ctl", "test", Default::default(), false, vec![], false);
        let (kick, _) = watch::channel(ByeReason::Kicked);

        struct Live {
            io: HostStreams,
            initiator: crate::secure::Initiator,
            client: quinn::Connection,
            client_router: Arc<Router>,
            _h: OwnedTask<()>,
            _c: OwnedTask<()>,
        }
        async fn start(
            host_me: &Identity,
            intro: &rete_proto::handshake::ControllerIntro,
            gate: &Limited,
            kick: &watch::Sender<ByeReason>,
            sid: u64,
            me: &Identity,
        ) -> Live {
            let (initiator, init) = initiate(InitiatorParams {
                code: 123_456,
                me,
                host_key: Some(*host_me.public()),
                pairing: None,
                intro,
            })
            .unwrap();
            let (client, host) = crate::tests::quic_pair().await;
            let (client_router, _c) = Router::start(&client);
            let (router, _h) = Router::start(&host);
            let inc = Incoming {
                conn: host,
                router,
                session_id: sid,
                init,
                code: 123_456,
                peer: rete_proto::signal::Peer {
                    name: "ctl".into(),
                    ip: "127.0.0.1".parse().unwrap(),
                },
                kick: kick.subscribe(),
                direct: None,
                file_limit: None,
            };
            let (io, _) = HostStreams::open(&inc, 1, 1, gate).await.unwrap();
            Live {
                io,
                initiator,
                client,
                client_router,
                _h,
                _c,
            }
        }

        let mut held = Vec::new();
        for sid in 1..=MAX_UNCONFIRMED_HANDSHAKES as u64 {
            let me = Identity::generate();
            held.push(start(&host_me, &intro, &gate, &kick, sid, &me).await);
        }
        assert_eq!(limits.unconfirmed(), MAX_UNCONFIRMED_HANDSHAKES);

        // 9번째: 핸드셰이크 시작에서 거부되고 컨트롤러는 RateLimited를 받는다.
        let me9 = Identity::generate();
        let (initiator9, init9) = initiate(InitiatorParams {
            code: 123_456,
            me: &me9,
            host_key: Some(*host_me.public()),
            pairing: None,
            intro: &intro,
        })
        .unwrap();
        let (client9, host9) = crate::tests::quic_pair().await;
        let (client_router9, _c9) = Router::start(&client9);
        let (router9, _h9) = Router::start(&host9);
        let inc9 = Incoming {
            conn: host9,
            router: router9,
            session_id: 9,
            init: init9,
            code: 123_456,
            peer: rete_proto::signal::Peer {
                name: "ctl".into(),
                ip: "127.0.0.1".parse().unwrap(),
            },
            kick: kick.subscribe(),
            direct: None,
            file_limit: None,
        };
        let (c, h) = tokio::join!(
            establish(&client_router9, &client9, 9, initiator9),
            HostStreams::open(&inc9, 1, 1, &gate),
        );
        assert!(h.is_err());
        assert_eq!(
            Problem::from_error(c.err().unwrap(), Problem::failed),
            Problem::PairingUnavailable
        );
        assert_eq!(limits.unconfirmed(), MAX_UNCONFIRMED_HANDSHAKES);

        // 1번 세션을 Confirm하면 자리가 하나 돌아온다.
        let first = held.remove(0);
        let established = establish(&first.client_router, &first.client, 1, first.initiator)
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while limits.unconfirmed() == MAX_UNCONFIRMED_HANDSHAKES {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the confirmation did not release the slot");
        assert_eq!(limits.unconfirmed(), MAX_UNCONFIRMED_HANDSHAKES - 1);

        // 이제 새 핸드셰이크가 들어온다.
        let me10 = Identity::generate();
        let extra = start(&host_me, &intro, &gate, &kick, 10, &me10).await;
        assert_eq!(limits.unconfirmed(), MAX_UNCONFIRMED_HANDSHAKES);
        drop((held, extra, established, first.io));
    }

    fn audit_sink() -> (
        Arc<dyn crate::enforcement::SnapshotAuditSink>,
        Arc<Mutex<Vec<crate::enforcement::SnapshotAuditRecord>>>,
    ) {
        let records: Arc<Mutex<Vec<crate::enforcement::SnapshotAuditRecord>>> = Arc::default();
        let captured = records.clone();
        let sink: Arc<dyn crate::enforcement::SnapshotAuditSink> =
            Arc::new(move |record: crate::enforcement::SnapshotAuditRecord| {
                captured.lock().unwrap().push(record);
                Ok(())
            });
        (sink, records)
    }

    fn with_enforcement_session(
        session_id: u64,
        intro: Admitted,
        module_decision: Arc<dyn Fn(u64, &str) -> Decision + Send + Sync>,
        enforcement: Option<Arc<EnforcementHub>>,
    ) -> Harness {
        with_enforcement_impl_session(
            session_id,
            intro,
            false,
            module_decision,
            enforcement,
            None,
            false,
        )
    }

    fn with_mic_decision(
        decision: Decision,
    ) -> (
        Harness,
        Arc<EnforcementHub>,
        Arc<Mutex<Vec<crate::enforcement::SnapshotAuditRecord>>>,
    ) {
        with_mic_decision_for(admitted(Admission::Known), decision)
    }

    fn with_mic_decision_for(
        intro: Admitted,
        decision: Decision,
    ) -> (
        Harness,
        Arc<EnforcementHub>,
        Arc<Mutex<Vec<crate::enforcement::SnapshotAuditRecord>>>,
    ) {
        let (sink, records) = audit_sink();
        let hub = Arc::new(EnforcementHub::with_audit(sink));
        let decisions = decision.clone();
        let h = with_enforcement(
            intro,
            false,
            Arc::new(move |_, module| {
                if module == "media.mic" {
                    decisions.clone()
                } else {
                    Decision::allow(rete_module::constraints::Constraints::unconstrained())
                }
            }),
            Some(hub.clone()),
            None,
        );
        (h, hub, records)
    }

    fn allow_unconstrained() -> Decision {
        Decision::allow(rete_module::constraints::Constraints::unconstrained())
    }

    fn allow_decisions(_: u64, _: &str) -> Decision {
        allow_unconstrained()
    }

    fn is_file_transfer_request_id(request_id: [u8; 16]) -> bool {
        request_id == FILES_MANAGER_REQUEST_ID || request_id == CLIPBOARD_FILES_REQUEST_ID
    }

    fn strip_file_transfer_notices(messages: Vec<HostMsg>) -> Vec<HostMsg> {
        messages
            .into_iter()
            .filter(|message| {
                !matches!(
                    message,
                    HostMsg::ApprovalNotice(notice)
                        if is_file_transfer_request_id(notice.request_id)
                )
            })
            .collect()
    }

    fn file_transfer_notices(messages: &[HostMsg]) -> Vec<rete_proto::session::ApprovalNotice> {
        messages
            .iter()
            .filter_map(|message| match message {
                HostMsg::ApprovalNotice(notice)
                    if is_file_transfer_request_id(notice.request_id) =>
                {
                    Some(*notice)
                }
                _ => None,
            })
            .collect()
    }

    fn capture_approval_notices(
        messages: &[HostMsg],
    ) -> Vec<rete_proto::capability::CaptureApprovalNotice> {
        messages
            .iter()
            .filter_map(|message| match message {
                HostMsg::ApprovalNotice(notice) => {
                    rete_proto::capability::CaptureApprovalNotice::from_approval_notice(notice)
                }
                _ => None,
            })
            .collect()
    }

    fn mic_refusal(messages: &[HostMsg], reason: ReasonCode) -> bool {
        let Some(extension_id) = module_extension_id("media.mic") else {
            return false;
        };
        messages.iter().any(|message| {
            matches!(
                message,
                HostMsg::ModuleRefusal(ModuleRefusal {
                    extension_id: id,
                    subsession_id: 0,
                    terminal_id: 0,
                    reason: wire,
                }) if *id == extension_id && *wire == reason.as_u8()
            )
        })
    }

    async fn activate_mic(h: &mut Harness) {
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        h.send(ControllerMsg::Mic { enabled: true }).await;
        h.settle().await;
        assert!(
            h.log.take().contains(&Call::Request(Request::Mic(true))),
            "mic request must reach the platform only after the module gate allows it"
        );
    }

    #[tokio::test]
    async fn mic_pending_request_promotes_to_allow_and_starts_mic() {
        use rete_module::decision::{ApprovalRequest, Approver, ParamsHash, PeerKeyHash};
        use rete_proto::session::ApprovalNotice;

        let deadline = unix_now() + 3600;
        let approval = ApprovalRequest {
            approver: Approver::HostUser,
            module: rete_module::manifest::ModuleId::new("media.mic"),
            peer: PeerKeyHash::zero(),
            params_hash: ParamsHash::zero(),
            expires_at: deadline,
        };
        let (mut h, hub, records) = with_mic_decision(Decision::pending(approval));
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();

        h.send(ControllerMsg::Mic { enabled: true }).await;
        h.settle().await;
        let messages = h.received().await;
        let pending = messages
            .iter()
            .find_map(|message| match message {
                HostMsg::ApprovalNotice(notice) => Some(*notice),
                _ => None,
            })
            .expect("pending mic must send ApprovalNotice state 0");
        let extension_id = rete_module::manifest::catalog::extension_id("media.mic").unwrap();
        assert_eq!(
            pending,
            ApprovalNotice {
                request_id: pending.request_id,
                extension_id,
                subsession_id: 0,
                approval_generation: 1,
                terminal_id: 0,
                state: 0,
            }
        );
        assert_ne!(pending.request_id, [0; 16]);
        assert!(
            !h.log
                .take()
                .iter()
                .any(|call| matches!(call, Call::Request(Request::Mic(true)))),
            "pending mic must not start before approval"
        );
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);

        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "media.mic".to_owned(),
            decision: allow_unconstrained(),
            now: unix_now(),
        });
        h.settle().await;
        let messages = h.received().await;
        assert!(messages.iter().any(|message| matches!(
            message,
            HostMsg::ApprovalNotice(ApprovalNotice {
                request_id,
                extension_id: id,
                subsession_id: 0,
                approval_generation: 2,
                terminal_id: 0,
                state: 1,
            }) if *request_id == pending.request_id && *id == extension_id
        )));
        assert!(
            h.log.take().contains(&Call::Request(Request::Mic(true))),
            "approved pending mic must start on the platform"
        );
        let holder = hub.exclusive_arbiter().holder("media.mic").unwrap();
        assert_eq!(holder.session_id, 7);
        h.express.mic(vec![9]);
        h.settle().await;
        assert!(
            h.log.take().contains(&Call::Mic(vec![9])),
            "approved pending mic must deliver controller audio to the sink"
        );
        assert!(records.lock().unwrap().is_empty());

        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
    }

    #[tokio::test]
    async fn mic_pending_toggle_off_clears_pending_entry() {
        use rete_module::decision::{ApprovalRequest, Approver, ParamsHash, PeerKeyHash};
        use rete_proto::session::ApprovalNotice;

        let deadline = unix_now() + 3600;
        let approval = ApprovalRequest {
            approver: Approver::HostUser,
            module: rete_module::manifest::ModuleId::new("media.mic"),
            peer: PeerKeyHash::zero(),
            params_hash: ParamsHash::zero(),
            expires_at: deadline,
        };
        let (mut h, hub, records) = with_mic_decision(Decision::pending(approval));
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();

        h.send(ControllerMsg::Mic { enabled: true }).await;
        h.settle().await;
        let messages = h.received().await;
        assert!(messages.iter().any(|message| matches!(
            message,
            HostMsg::ApprovalNotice(ApprovalNotice {
                approval_generation: 1,
                state: 0,
                terminal_id: 0,
                ..
            })
        )));

        h.send(ControllerMsg::Mic { enabled: false }).await;
        h.settle().await;
        let cancelled = h.received().await;
        assert!(
            cancelled.iter().any(|message| matches!(
                message,
                HostMsg::ApprovalNotice(rete_proto::session::ApprovalNotice {
                    approval_generation: 2,
                    state: 2,
                    ..
                })
            )),
            "mic off must close pending approval with a terminal notice: {cancelled:?}"
        );
        assert!(
            cancelled
                .iter()
                .any(|message| matches!(message, HostMsg::ApprovalCancel(_))),
            "mic off must send ApprovalCancel for the pending request: {cancelled:?}"
        );
        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "media.mic".to_owned(),
            decision: allow_unconstrained(),
            now: unix_now(),
        });
        h.settle().await;
        let messages = h.received().await;
        assert!(
            !messages
                .iter()
                .any(|message| matches!(message, HostMsg::ApprovalNotice(_))),
            "cancelled pending mic must not receive a late approval notice: {messages:?}"
        );
        assert!(
            !h.log
                .take()
                .iter()
                .any(|call| matches!(call, Call::Request(Request::Mic(true)))),
            "cancelled pending mic must not start on the platform"
        );
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
        assert!(records.lock().unwrap().is_empty());

        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[cfg(not(feature = "test-no-terminal"))]
    #[tokio::test]
    async fn terminal_pending_request_promotes_to_allow_and_starts_shell() {
        use rete_module::decision::{ApprovalRequest, Approver, ParamsHash, PeerKeyHash};
        use rete_proto::session::ApprovalNotice;
        use rete_proto::terminal::{TermRequest, TermSize};

        let deadline = unix_now() + 3600;
        let approval = ApprovalRequest {
            approver: Approver::HostUser,
            module: rete_module::manifest::ModuleId::new("terminal"),
            peer: PeerKeyHash::zero(),
            params_hash: ParamsHash::zero(),
            expires_at: deadline,
        };
        let shells = Arc::new(FakeShells::new(None));
        let host = TermHost::new(shells);
        let (sink, records) = audit_sink();
        let hub = Arc::new(EnforcementHub::with_audit(sink));
        let decisions = approval;
        let mut h = with_enforcement(
            Admitted {
                mode: SessionMode::Terminal,
                ..admitted(Admission::Known)
            },
            false,
            Arc::new(move |_, module| {
                if module == "terminal" {
                    Decision::pending(decisions.clone())
                } else {
                    allow_unconstrained()
                }
            }),
            Some(hub.clone()),
            Some(host.clone()),
        );
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();

        h.send(ControllerMsg::Terminal(Some(TermRequest::Open {
            id: 1,
            size: TermSize { cols: 80, rows: 24 },
            resume: None,
        })))
        .await;
        h.settle().await;
        let messages = h.received().await;
        let pending = messages
            .iter()
            .find_map(|message| match message {
                HostMsg::ApprovalNotice(notice) => Some(*notice),
                _ => None,
            })
            .expect("pending terminal open must send ApprovalNotice state 0");
        let extension_id = rete_module::manifest::catalog::extension_id("terminal").unwrap();
        assert_eq!(
            pending,
            ApprovalNotice {
                request_id: pending.request_id,
                extension_id,
                subsession_id: 0,
                approval_generation: 1,
                terminal_id: 1,
                state: 0,
            }
        );
        assert_eq!(host.count(), 0);

        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "terminal".to_owned(),
            decision: allow_unconstrained(),
            now: unix_now(),
        });
        let messages = h
            .until(|message| {
                matches!(
                    message,
                    HostMsg::Terminal(Some(TermEvent::Opened { id: 1, .. }))
                )
            })
            .await;
        assert!(messages.iter().any(|message| matches!(
            message,
            HostMsg::ApprovalNotice(ApprovalNotice {
                request_id,
                extension_id: id,
                subsession_id: 0,
                approval_generation: 2,
                terminal_id: 1,
                state: 1,
            }) if *request_id == pending.request_id && *id == extension_id
        )));
        assert_eq!(host.count(), 1);
        assert!(records.lock().unwrap().is_empty());

        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[cfg(not(feature = "test-no-terminal"))]
    #[tokio::test]
    async fn terminal_pending_close_removes_entry_and_suppresses_late_notices() {
        use rete_module::decision::{ApprovalRequest, Approver, ParamsHash, PeerKeyHash};
        use rete_proto::terminal::{TermRequest, TermSize};

        let deadline = unix_now() + 3600;
        let approval = ApprovalRequest {
            approver: Approver::HostUser,
            module: rete_module::manifest::ModuleId::new("terminal"),
            peer: PeerKeyHash::zero(),
            params_hash: ParamsHash::zero(),
            expires_at: deadline,
        };
        let shells = Arc::new(FakeShells::new(None));
        let host = TermHost::new(shells);
        let (sink, records) = audit_sink();
        let hub = Arc::new(EnforcementHub::with_audit(sink));
        let decisions = approval;
        let mut h = with_enforcement(
            Admitted {
                mode: SessionMode::Terminal,
                ..admitted(Admission::Known)
            },
            false,
            Arc::new(move |_, module| {
                if module == "terminal" {
                    Decision::pending(decisions.clone())
                } else {
                    allow_unconstrained()
                }
            }),
            Some(hub.clone()),
            Some(host.clone()),
        );
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();

        h.send(ControllerMsg::Terminal(Some(TermRequest::Open {
            id: 1,
            size: TermSize { cols: 80, rows: 24 },
            resume: None,
        })))
        .await;
        h.settle().await;
        let _ = h.received().await;

        h.send(ControllerMsg::Terminal(Some(TermRequest::Close { id: 1 })))
            .await;
        h.settle().await;
        assert!(h.received().await.is_empty());
        assert_eq!(host.count(), 0);

        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "terminal".to_owned(),
            decision: allow_unconstrained(),
            now: unix_now(),
        });
        h.settle().await;
        let after_allow = h.received().await;
        assert!(
            !after_allow
                .iter()
                .any(|message| matches!(message, HostMsg::ApprovalNotice(_))),
            "closed pending request must not receive an approval notice: {after_allow:?}"
        );
        assert_eq!(host.count(), 0);

        hub.send(EnforcementSignal::ApprovalExpired {
            session_id: Some(7),
            module: "terminal".to_owned(),
            now: deadline,
        });
        h.settle().await;
        let after_expiry = h.received().await;
        assert!(
            !after_expiry.iter().any(|message| matches!(
                message,
                HostMsg::ApprovalNotice(_) | HostMsg::ModuleRefusal(_)
            )),
            "closed pending request must not receive late notices or refusals: {after_expiry:?}"
        );
        assert!(
            !h.task.is_finished(),
            "core terminal session must stay alive"
        );
        assert!(records.lock().unwrap().is_empty());

        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn snapshot_path_policy_immediate_deny_terminates_active_mic() {
        let (mut h, hub, records) = with_mic_decision(Decision::allow(
            rete_module::constraints::Constraints::unconstrained(),
        ));
        activate_mic(&mut h).await;
        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "media.mic".to_owned(),
            decision: Decision::deny(ReasonCode::PolicyDenied),
            now: unix_now(),
        });
        h.settle().await;
        let log = h.log.take();
        assert!(log.contains(&Call::ModuleTerminated(
            "media.mic".to_owned(),
            ReasonCode::PolicyDenied
        )));
        assert!(log.contains(&Call::Request(Request::Mic(false))));
        let audit = records.lock().unwrap().clone();
        assert_eq!(audit.len(), 1);
        assert_eq!(
            audit[0].exception,
            rete_module::decision::SnapshotExceptionKind::PolicyImmediateDeny
        );
        assert_eq!(audit[0].reason, ReasonCode::PolicyDenied);
        assert_eq!(
            audit[0].event,
            rete_module::audit::AuditEventValue::ModuleDenied
        );
        // The core session continues after the module subsession ends.
        h.send(ControllerMsg::Settings(fast())).await;
        h.settle().await;
        assert!(
            h.log
                .take()
                .contains(&Call::Request(Request::Settings(fast().sanitized())))
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn snapshot_path_time_limited_expiry_terminates_active_mic() {
        let deadline = unix_now() + 3600;
        let (mut h, hub, records) = with_mic_decision(Decision::allow(
            rete_module::constraints::Constraints::time_limited(deadline),
        ));
        activate_mic(&mut h).await;
        hub.send(EnforcementSignal::Tick {
            session_id: Some(7),
            now: deadline,
        });
        h.settle().await;
        let log = h.log.take();
        assert!(log.contains(&Call::ModuleTerminated(
            "media.mic".to_owned(),
            ReasonCode::PolicyDenied
        )));
        let audit = records.lock().unwrap().clone();
        assert_eq!(audit.len(), 1);
        assert_eq!(
            audit[0].exception,
            rete_module::decision::SnapshotExceptionKind::TimeLimitedExpired
        );
        assert_eq!(audit[0].reason, ReasonCode::PolicyDenied);
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn snapshot_path_approval_expiry_terminates_pending_mic() {
        let deadline = unix_now() + 3600;
        let approval = rete_module::decision::ApprovalRequest {
            approver: rete_module::decision::Approver::HostUser,
            module: rete_module::manifest::ModuleId::new("media.mic"),
            peer: rete_module::decision::PeerKeyHash::zero(),
            params_hash: rete_module::decision::ParamsHash::zero(),
            expires_at: deadline,
        };
        let (mut h, hub, records) = with_mic_decision(Decision::pending(approval));
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        h.send(ControllerMsg::Mic { enabled: true }).await;
        h.settle().await;
        assert!(
            !h.log.take().contains(&Call::Request(Request::Mic(true))),
            "a pending module must not start before approval"
        );
        hub.send(EnforcementSignal::ApprovalExpired {
            session_id: Some(7),
            module: "media.mic".to_owned(),
            now: deadline,
        });
        h.settle().await;
        let log = h.log.take();
        assert!(log.contains(&Call::ModuleTerminated(
            "media.mic".to_owned(),
            ReasonCode::ApprovalDenied
        )));
        let audit = records.lock().unwrap().clone();
        assert_eq!(audit.len(), 1);
        assert_eq!(
            audit[0].exception,
            rete_module::decision::SnapshotExceptionKind::ApprovalExpired
        );
        assert_eq!(audit[0].reason, ReasonCode::ApprovalDenied);
        assert_eq!(audit[0].kind, rete_module::audit::AuditEventKind::Approval);
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn snapshot_path_local_runtime_disable_terminates_active_mic() {
        let (mut h, hub, records) = with_mic_decision(Decision::allow(
            rete_module::constraints::Constraints::unconstrained(),
        ));
        activate_mic(&mut h).await;
        hub.send(EnforcementSignal::LocalRuntimeDisabled {
            session_id: None,
            module: "media.mic".to_owned(),
            now: unix_now(),
        });
        h.settle().await;
        let log = h.log.take();
        assert!(log.contains(&Call::ModuleTerminated(
            "media.mic".to_owned(),
            ReasonCode::DisabledLocal
        )));
        assert!(log.contains(&Call::Request(Request::Mic(false))));
        let audit = records.lock().unwrap().clone();
        assert_eq!(audit.len(), 1);
        assert_eq!(
            audit[0].exception,
            rete_module::decision::SnapshotExceptionKind::LocalRuntimeDisabled
        );
        assert_eq!(audit[0].reason, ReasonCode::DisabledLocal);
        assert_eq!(
            audit[0].event,
            rete_module::audit::AuditEventValue::ModuleDisabled
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn snapshot_path_policy_ttl_expiry_terminates_active_risky_mic() {
        let (mut h, hub, records) = with_mic_decision(Decision::allow(
            rete_module::constraints::Constraints::unconstrained(),
        ));
        activate_mic(&mut h).await;
        hub.send(EnforcementSignal::PolicyStale {
            session_id: Some(7),
            state: rete_module::decision::StalePolicyState::ExpiredWithinRetention,
            now: unix_now(),
        });
        h.settle().await;
        assert!(records.lock().unwrap().is_empty());
        assert!(
            !h.log
                .take()
                .iter()
                .any(|call| matches!(call, Call::ModuleTerminated(..)))
        );
        hub.send(EnforcementSignal::PolicyStale {
            session_id: Some(7),
            state: rete_module::decision::StalePolicyState::ExpiredBeyondRetention,
            now: unix_now(),
        });
        h.settle().await;
        let log = h.log.take();
        assert!(log.contains(&Call::ModuleTerminated(
            "media.mic".to_owned(),
            ReasonCode::PolicyDenied
        )));
        let audit = records.lock().unwrap().clone();
        assert_eq!(audit.len(), 1);
        assert_eq!(
            audit[0].exception,
            rete_module::decision::SnapshotExceptionKind::PolicyTtlExpired
        );
        assert_eq!(audit[0].reason, ReasonCode::PolicyDenied);
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    fn ext() -> SessionMode {
        use rete_proto::handshake::ExtensionResolution;
        SessionMode::Extension(ExtensionResolution {
            width: 1280,
            height: 720,
        })
    }

    #[tokio::test]
    async fn extension_mic_policy_deny_matches_desktop() {
        for mode in [SessionMode::Desktop, ext()] {
            // Request-time policy deny: the platform is never started and the
            // refusal carries policy_denied.
            let (mut h, _hub, _records) = with_mic_decision_for(
                Admitted {
                    mode,
                    ..admitted(Admission::Known)
                },
                Decision::deny(ReasonCode::PolicyDenied),
            );
            h.confirm();
            h.settle().await;
            let _ = h.received().await;
            h.log.take();
            h.send(ControllerMsg::Mic { enabled: true }).await;
            h.settle().await;
            assert!(
                h.log.take().is_empty(),
                "{mode:?} policy-denied mic must not reach the platform"
            );
            let messages = h.received().await;
            assert!(
                mic_refusal(&messages, ReasonCode::PolicyDenied),
                "{mode:?} request deny must surface policy_denied: {messages:?}"
            );
            h.send(ControllerMsg::Settings(fast())).await;
            h.settle().await;
            assert!(
                h.log
                    .take()
                    .contains(&Call::Request(Request::Settings(fast().sanitized()))),
                "{mode:?} core session must continue after request deny"
            );
            drop(h.to_host);
            assert!(h.task.await.unwrap().is_ok());

            // Active policy immediate deny through the snapshot exception path.
            let (mut h, hub, records) = with_mic_decision_for(
                Admitted {
                    mode,
                    ..admitted(Admission::Known)
                },
                allow_unconstrained(),
            );
            activate_mic(&mut h).await;
            hub.send(EnforcementSignal::PolicyDecision {
                session_id: Some(7),
                module: "media.mic".to_owned(),
                decision: Decision::deny(ReasonCode::PolicyDenied),
                now: unix_now(),
            });
            h.settle().await;
            let log = h.log.take();
            assert!(log.contains(&Call::ModuleTerminated(
                "media.mic".to_owned(),
                ReasonCode::PolicyDenied
            )));
            assert!(log.contains(&Call::Request(Request::Mic(false))));
            let messages = h.received().await;
            assert!(
                mic_refusal(&messages, ReasonCode::PolicyDenied),
                "{mode:?} snapshot deny must surface policy_denied: {messages:?}"
            );
            let audit = records.lock().unwrap().clone();
            assert_eq!(audit.len(), 1);
            assert_eq!(
                audit[0].exception,
                rete_module::decision::SnapshotExceptionKind::PolicyImmediateDeny
            );
            assert_eq!(audit[0].reason, ReasonCode::PolicyDenied);
            assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
            h.send(ControllerMsg::Settings(fast())).await;
            h.settle().await;
            assert!(
                h.log
                    .take()
                    .contains(&Call::Request(Request::Settings(fast().sanitized()))),
                "{mode:?} core session must continue after snapshot deny"
            );
            drop(h.to_host);
            assert!(h.task.await.unwrap().is_ok());
        }
    }

    #[tokio::test]
    async fn extension_mic_approval_pending_then_expiry_matches_desktop() {
        let deadline = unix_now() + 3600;
        let approval = rete_module::decision::ApprovalRequest {
            approver: rete_module::decision::Approver::HostUser,
            module: rete_module::manifest::ModuleId::new("media.mic"),
            peer: rete_module::decision::PeerKeyHash::zero(),
            params_hash: rete_module::decision::ParamsHash::zero(),
            expires_at: deadline,
        };
        let (mut h, hub, records) = with_mic_decision_for(
            Admitted {
                mode: ext(),
                ..admitted(Admission::Known)
            },
            Decision::pending(approval),
        );
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        h.send(ControllerMsg::Mic { enabled: true }).await;
        h.settle().await;
        let log = h.log.take();
        assert!(
            !log.contains(&Call::Request(Request::Mic(true))),
            "pending Extension mic must not start before approval"
        );
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
        // Pending keeps the core session usable while approval is outstanding.
        h.send(ControllerMsg::Settings(fast())).await;
        h.settle().await;
        assert!(
            h.log
                .take()
                .contains(&Call::Request(Request::Settings(fast().sanitized())))
        );

        hub.send(EnforcementSignal::ApprovalExpired {
            session_id: Some(7),
            module: "media.mic".to_owned(),
            now: deadline,
        });
        h.settle().await;
        let log = h.log.take();
        assert!(log.contains(&Call::ModuleTerminated(
            "media.mic".to_owned(),
            ReasonCode::ApprovalDenied
        )));
        let messages = h.received().await;
        assert!(
            mic_refusal(&messages, ReasonCode::ApprovalDenied),
            "extension approval expiry must refuse with approval_denied: {messages:?}"
        );
        let audit = records.lock().unwrap().clone();
        assert_eq!(audit.len(), 1);
        assert_eq!(
            audit[0].exception,
            rete_module::decision::SnapshotExceptionKind::ApprovalExpired
        );
        assert_eq!(audit[0].reason, ReasonCode::ApprovalDenied);
        assert_eq!(audit[0].kind, rete_module::audit::AuditEventKind::Approval);
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
        h.send(ControllerMsg::Settings(fast())).await;
        h.settle().await;
        assert!(
            h.log
                .take()
                .contains(&Call::Request(Request::Settings(fast().sanitized())))
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn extension_mic_audit_failure_fails_closed_without_ending_core_session() {
        use crate::enforcement::{SnapshotAuditError, SnapshotAuditRecord, SnapshotAuditSink};
        let failing: Arc<dyn SnapshotAuditSink> = Arc::new(|_record: SnapshotAuditRecord| {
            Err(SnapshotAuditError::new("audit disk full"))
        });
        let hub = Arc::new(EnforcementHub::with_audit(failing));
        let mut h = with_enforcement(
            Admitted {
                mode: ext(),
                ..admitted(Admission::Known)
            },
            false,
            Arc::new(|_, _| allow_unconstrained()),
            Some(hub.clone()),
            None,
        );
        activate_mic(&mut h).await;
        hub.send(EnforcementSignal::LocalRuntimeDisabled {
            session_id: Some(7),
            module: "media.mic".to_owned(),
            now: unix_now(),
        });
        h.settle().await;
        let log = h.log.take();
        assert!(log.contains(&Call::ModuleTerminated(
            "media.mic".to_owned(),
            ReasonCode::AuditUnavailable
        )));
        assert!(log.contains(&Call::Request(Request::Mic(false))));
        let messages = h.received().await;
        assert!(
            mic_refusal(&messages, ReasonCode::AuditUnavailable),
            "extension audit failure must fail closed with audit_unavailable: {messages:?}"
        );
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
        h.send(ControllerMsg::Settings(fast())).await;
        h.settle().await;
        assert!(
            h.log
                .take()
                .contains(&Call::Request(Request::Settings(fast().sanitized())))
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    struct UnavailableAudit;

    impl crate::enforcement::SnapshotAuditSink for UnavailableAudit {
        fn record(
            &self,
            _record: crate::enforcement::SnapshotAuditRecord,
        ) -> Result<(), crate::enforcement::SnapshotAuditError> {
            Ok(())
        }

        fn check_new_session(
            &self,
            module: &str,
        ) -> Result<(), crate::enforcement::SnapshotAuditError> {
            if rete_module::decision::is_risky(module) {
                Err(crate::enforcement::SnapshotAuditError::new(
                    "audit storage unavailable",
                ))
            } else {
                Ok(())
            }
        }
    }

    struct ActionAuditSink {
        actions: tokio::sync::broadcast::Sender<AuditFailClosedAction>,
        records: Arc<Mutex<Vec<crate::enforcement::SnapshotAuditRecord>>>,
    }

    impl crate::enforcement::SnapshotAuditSink for ActionAuditSink {
        fn record(
            &self,
            record: crate::enforcement::SnapshotAuditRecord,
        ) -> Result<(), crate::enforcement::SnapshotAuditError> {
            self.records.lock().unwrap().push(record);
            Ok(())
        }

        fn subscribe_fail_closed(
            &self,
        ) -> Option<tokio::sync::broadcast::Receiver<AuditFailClosedAction>> {
            Some(self.actions.subscribe())
        }
    }

    #[tokio::test]
    async fn audit_fail_closed_action_releases_active_mic() {
        let (actions, _) = tokio::sync::broadcast::channel(8);
        let records: Arc<Mutex<Vec<crate::enforcement::SnapshotAuditRecord>>> = Arc::default();
        let sink = Arc::new(ActionAuditSink {
            actions: actions.clone(),
            records: records.clone(),
        });
        let hub = Arc::new(EnforcementHub::with_audit(sink));
        let mut h = with_enforcement(
            admitted(Admission::Known),
            false,
            Arc::new(|_, _| allow_unconstrained()),
            Some(hub.clone()),
            None,
        );
        activate_mic(&mut h).await;
        actions
            .send(AuditFailClosedAction::ReleaseMicLeases)
            .unwrap();
        h.settle().await;
        let log = h.log.take();
        assert!(log.contains(&Call::ModuleTerminated(
            "media.mic".to_owned(),
            ReasonCode::AuditUnavailable
        )));
        assert!(log.contains(&Call::Request(Request::Mic(false))));
        let messages = h.received().await;
        assert!(
            mic_refusal(&messages, ReasonCode::AuditUnavailable),
            "audit fail-closed mic must refuse with audit_unavailable: {messages:?}"
        );
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
        assert_eq!(records.lock().unwrap().len(), 1);
        h.send(ControllerMsg::Settings(fast())).await;
        h.settle().await;
        assert!(
            h.log
                .take()
                .contains(&Call::Request(Request::Settings(fast().sanitized())))
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[cfg(not(feature = "test-no-terminal"))]
    #[tokio::test]
    async fn audit_fail_closed_action_kills_active_terminal() {
        use rete_proto::terminal::TermRequest;

        let shells = Arc::new(FakeShells::new(None));
        let killed = shells.killed.clone();
        let host = TermHost::new(shells);
        let (actions, _) = tokio::sync::broadcast::channel(8);
        let records: Arc<Mutex<Vec<crate::enforcement::SnapshotAuditRecord>>> = Arc::default();
        let sink = Arc::new(ActionAuditSink {
            actions: actions.clone(),
            records: records.clone(),
        });
        let hub = Arc::new(EnforcementHub::with_audit(sink));
        let mut h = with_enforcement(
            Admitted {
                mode: SessionMode::Terminal,
                ..admitted(Admission::Known)
            },
            false,
            Arc::new(|_, _| allow_unconstrained()),
            Some(hub),
            Some(host.clone()),
        );
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        h.send(ControllerMsg::Terminal(Some(TermRequest::Open {
            id: 1,
            size: TermSize { cols: 80, rows: 24 },
            resume: None,
        })))
        .await;
        h.until(|message| {
            matches!(
                message,
                HostMsg::Terminal(Some(TermEvent::Opened { id: 1, .. }))
            )
        })
        .await;
        assert_eq!(host.count(), 1);

        actions
            .send(AuditFailClosedAction::KillTerminalSessions)
            .unwrap();
        let refused = h
            .until(|message| matches!(message, HostMsg::ModuleRefusal(_)))
            .await;
        assert!(killed.load(Ordering::SeqCst));
        assert_eq!(host.count(), 0);
        assert!(refused.iter().any(|message| matches!(
            message,
            HostMsg::ModuleRefusal(ModuleRefusal {
                extension_id,
                subsession_id: 0,
                terminal_id: 1,
                reason,
            }) if *extension_id
                == rete_module::manifest::catalog::extension_id("terminal").unwrap()
                && *reason == ReasonCode::AuditUnavailable.as_u8()
        )));
        let log = h.log.take();
        assert!(log.contains(&Call::ModuleTerminated(
            "terminal".to_owned(),
            ReasonCode::AuditUnavailable
        )));
        assert_eq!(records.lock().unwrap().len(), 1);
        h.ended_ok().await;
        drop(h.to_host);
    }

    #[tokio::test]
    async fn new_risky_mic_session_fails_closed_when_audit_unavailable() {
        let hub = Arc::new(EnforcementHub::with_audit(Arc::new(UnavailableAudit)));
        let mut h = with_enforcement(
            admitted(Admission::Known),
            false,
            Arc::new(|_, _| allow_unconstrained()),
            Some(hub.clone()),
            None,
        );
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();

        h.send(ControllerMsg::Mic { enabled: true }).await;
        h.settle().await;
        assert!(
            !h.log
                .take()
                .iter()
                .any(|call| matches!(call, Call::Request(Request::Mic(true)))),
            "audit-unavailable risky mic must not start on the platform"
        );
        let messages = h.received().await;
        assert!(
            mic_refusal(&messages, ReasonCode::AuditUnavailable),
            "must refuse with audit_unavailable: {messages:?}"
        );
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
        // The core session continues.
        h.send(ControllerMsg::Settings(fast())).await;
        h.settle().await;
        assert!(
            h.log
                .take()
                .contains(&Call::Request(Request::Settings(fast().sanitized())))
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[cfg(not(feature = "test-no-terminal"))]
    #[tokio::test]
    async fn new_risky_terminal_session_fails_closed_when_audit_unavailable() {
        let hub = Arc::new(EnforcementHub::with_audit(Arc::new(UnavailableAudit)));
        let mut h = with_enforcement(
            Admitted {
                mode: SessionMode::Terminal,
                ..admitted(Admission::Known)
            },
            false,
            Arc::new(|_, _| allow_unconstrained()),
            Some(hub),
            None,
        );
        h.confirm();
        let messages = h
            .until(|message| matches!(message, HostMsg::ModuleRefusal(_)))
            .await;
        assert!(messages.iter().any(|message| matches!(
            message,
            HostMsg::ModuleRefusal(ModuleRefusal {
                extension_id,
                subsession_id: 0,
                terminal_id: 0,
                reason,
            }) if Some(*extension_id)
                == rete_module::manifest::catalog::extension_id("terminal")
                && *reason == ReasonCode::AuditUnavailable.as_u8()
        )));
        let log = h.log.take();
        assert!(
            !log.iter().any(|call| matches!(call, Call::Start(_))),
            "audit-unavailable terminal must not start the platform: {log:?}"
        );
        assert!(log.contains(&Call::ModuleTerminated(
            "terminal".to_owned(),
            ReasonCode::AuditUnavailable
        )));
        h.ended_ok().await;
        drop(h.to_host);
    }

    #[tokio::test]
    async fn snapshot_path_policy_allow_promotes_pending_mic_snapshot() {
        let deadline = unix_now() + 3600;
        let approval = rete_module::decision::ApprovalRequest {
            approver: rete_module::decision::Approver::HostUser,
            module: rete_module::manifest::ModuleId::new("media.mic"),
            peer: rete_module::decision::PeerKeyHash::zero(),
            params_hash: rete_module::decision::ParamsHash::zero(),
            expires_at: deadline,
        };
        let (mut h, hub, records) = with_mic_decision(Decision::pending(approval));
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        h.send(ControllerMsg::Mic { enabled: true }).await;
        h.settle().await;
        assert!(
            !h.log
                .take()
                .iter()
                .any(|call| matches!(call, Call::Request(Request::Mic(true)))),
            "pending mic must not start before approval"
        );

        // HostM1 publishes the verified Allow transition for the pending module.
        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "media.mic".to_owned(),
            decision: allow_unconstrained(),
            now: unix_now(),
        });
        h.settle().await;
        // TTL staleness only terminates a risky *Allow* snapshot, so this
        // exercises that the active Pending snapshot was promoted.
        hub.send(EnforcementSignal::PolicyStale {
            session_id: Some(7),
            state: rete_module::decision::StalePolicyState::ExpiredBeyondRetention,
            now: unix_now(),
        });
        h.settle().await;
        let log = h.log.take();
        assert!(log.contains(&Call::ModuleTerminated(
            "media.mic".to_owned(),
            ReasonCode::PolicyDenied
        )));
        let audit = records.lock().unwrap().clone();
        assert_eq!(audit.len(), 1);
        assert_eq!(
            audit[0].exception,
            rete_module::decision::SnapshotExceptionKind::PolicyTtlExpired
        );
        assert_eq!(audit[0].reason, ReasonCode::PolicyDenied);
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);

        h.send(ControllerMsg::Settings(fast())).await;
        h.settle().await;
        assert!(
            h.log
                .take()
                .contains(&Call::Request(Request::Settings(fast().sanitized())))
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn snapshot_path_approval_expiry_terminates_active_allow_mic() {
        let deadline = unix_now() + 3600;
        let approval = rete_module::decision::ApprovalRequest {
            approver: rete_module::decision::Approver::HostUser,
            module: rete_module::manifest::ModuleId::new("media.mic"),
            peer: rete_module::decision::PeerKeyHash::zero(),
            params_hash: rete_module::decision::ParamsHash::zero(),
            expires_at: deadline,
        };
        let (mut h, hub, records) = with_mic_decision(Decision::pending(approval));
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        h.send(ControllerMsg::Mic { enabled: true }).await;
        h.settle().await;
        let _ = h.received().await;
        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "media.mic".to_owned(),
            decision: allow_unconstrained(),
            now: unix_now(),
        });
        h.settle().await;
        assert!(h.log.take().contains(&Call::Request(Request::Mic(true))));
        hub.send(EnforcementSignal::ApprovalExpired {
            session_id: Some(7),
            module: "media.mic".to_owned(),
            now: deadline,
        });
        h.settle().await;
        let log = h.log.take();
        assert!(log.contains(&Call::ModuleTerminated(
            "media.mic".to_owned(),
            ReasonCode::ApprovalDenied
        )));
        assert!(log.contains(&Call::Request(Request::Mic(false))));
        let audit = records.lock().unwrap().clone();
        assert_eq!(audit.len(), 1);
        assert_eq!(
            audit[0].exception,
            rete_module::decision::SnapshotExceptionKind::ApprovalExpired
        );
        assert_eq!(audit[0].reason, ReasonCode::ApprovalDenied);
        assert_eq!(audit[0].kind, rete_module::audit::AuditEventKind::Approval);
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
        assert_eq!(h.mic_release_observed.lock().unwrap().as_slice(), &[true]);

        // The core session continues after the module subsession ends.
        h.send(ControllerMsg::Settings(fast())).await;
        h.settle().await;
        assert!(
            h.log
                .take()
                .contains(&Call::Request(Request::Settings(fast().sanitized())))
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn mic_exclusive_lease_releases_after_platform_on_all_paths() {
        // Toggle off.
        let (mut h, hub, _records) = with_mic_decision(allow_unconstrained());
        activate_mic(&mut h).await;
        h.send(ControllerMsg::Mic { enabled: false }).await;
        h.settle().await;
        assert!(h.log.take().contains(&Call::Request(Request::Mic(false))));
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
        assert_eq!(
            h.mic_release_observed.lock().unwrap().as_slice(),
            &[true],
            "toggle-off must release the exclusive lease only after platform Mic(false)"
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());

        // View-only downgrade.
        let (mut h, hub, _records) = with_mic_decision(allow_unconstrained());
        activate_mic(&mut h).await;
        h.policy.send_replace(true);
        h.settle().await;
        assert!(
            h.log
                .take()
                .contains(&Call::Request(Request::ViewOnly(true)))
        );
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
        assert_eq!(
            h.mic_release_observed.lock().unwrap().as_slice(),
            &[true],
            "view-only downgrade must release the exclusive lease only after platform ViewOnly"
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());

        // Snapshot termination.
        let (mut h, hub, _records) = with_mic_decision(allow_unconstrained());
        activate_mic(&mut h).await;
        hub.send(EnforcementSignal::LocalRuntimeDisabled {
            session_id: None,
            module: "media.mic".to_owned(),
            now: unix_now(),
        });
        h.settle().await;
        assert!(h.log.take().contains(&Call::Request(Request::Mic(false))));
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
        assert_eq!(
            h.mic_release_observed.lock().unwrap().as_slice(),
            &[true],
            "snapshot termination must release the exclusive lease only after platform Mic(false)"
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());

        // Session stop with an active microphone.
        let (mut h, hub, _records) = with_mic_decision(allow_unconstrained());
        activate_mic(&mut h).await;
        let observed = h.mic_release_observed.clone();
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
        assert_eq!(
            observed.lock().unwrap().as_slice(),
            &[true],
            "session stop must release the platform microphone before the exclusive lease"
        );
    }

    #[tokio::test]
    async fn audit_records_carry_controller_peer_hash_and_random_session_id() {
        let (mut h, hub, records) = with_mic_decision(allow_unconstrained());
        activate_mic(&mut h).await;
        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "media.mic".to_owned(),
            decision: Decision::deny(ReasonCode::PolicyDenied),
            now: unix_now(),
        });
        h.settle().await;
        let audit = records.lock().unwrap().clone();
        assert_eq!(audit.len(), 1);
        let expected_peer = peer_device_from_public_key(&[1; 32]);
        assert_eq!(audit[0].session_id, 7);
        assert_eq!(audit[0].peer_device, expected_peer);
        assert_eq!(audit[0].session_audit_id.len(), 16);
        assert_ne!(audit[0].session_audit_id, [0u8; 16]);
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn extension_mic_exclusive_conflict_refuses_module_busy_without_preemption() {
        let hub = Arc::new(EnforcementHub::new());
        let decisions = Arc::new(allow_decisions);
        let intro = || Admitted {
            mode: ext(),
            ..admitted(Admission::Known)
        };
        let mut first = with_enforcement_session(7, intro(), decisions.clone(), Some(hub.clone()));
        let mut second = with_enforcement_session(8, intro(), decisions, Some(hub.clone()));
        for h in [&mut first, &mut second] {
            h.confirm();
            h.settle().await;
            let _ = h.received().await;
            h.log.take();
        }

        first.send(ControllerMsg::Mic { enabled: true }).await;
        first.settle().await;
        assert!(
            first
                .log
                .take()
                .contains(&Call::Request(Request::Mic(true)))
        );
        let holder = hub.exclusive_arbiter().holder("media.mic").unwrap();
        assert_eq!(holder.session_id, 7);
        let first_seq = holder.arrival_seq;

        second.send(ControllerMsg::Mic { enabled: true }).await;
        second.settle().await;
        assert!(
            !second
                .log
                .take()
                .iter()
                .any(|call| matches!(call, Call::Request(Request::Mic(true)))),
            "conflicting Extension controller must not reach the platform"
        );
        let messages = second.received().await;
        assert!(
            mic_refusal(&messages, ReasonCode::ModuleBusy),
            "Exclusive conflict must surface module_busy: {messages:?}"
        );
        assert_eq!(
            hub.exclusive_arbiter()
                .holder("media.mic")
                .unwrap()
                .session_id,
            7,
            "the existing holder is not preempted"
        );
        assert!(
            hub.exclusive_arbiter().last_arrival_seq() > first_seq,
            "the refused request consumes a later monotonic arrival sequence"
        );
        assert!(
            !first
                .log
                .take()
                .contains(&Call::Request(Request::Mic(false)))
        );
        // The refused Extension session stays alive for core requests.
        second.send(ControllerMsg::Settings(fast())).await;
        second.settle().await;
        assert!(
            second
                .log
                .take()
                .contains(&Call::Request(Request::Settings(fast().sanitized())))
        );

        first.send(ControllerMsg::Mic { enabled: false }).await;
        first.settle().await;
        assert!(
            first
                .log
                .take()
                .contains(&Call::Request(Request::Mic(false)))
        );
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);

        second.send(ControllerMsg::Mic { enabled: true }).await;
        second.settle().await;
        assert!(
            second
                .log
                .take()
                .contains(&Call::Request(Request::Mic(true)))
        );
        let second_holder = hub.exclusive_arbiter().holder("media.mic").unwrap();
        assert_eq!(second_holder.session_id, 8);
        assert!(second_holder.arrival_seq > first_seq);

        drop(first.to_host);
        drop(second.to_host);
        assert!(first.task.await.unwrap().is_ok());
        assert!(second.task.await.unwrap().is_ok());
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
    }

    #[tokio::test]
    async fn concurrent_mic_requests_grant_one_controller_and_refuse_the_other() {
        let hub = Arc::new(EnforcementHub::new());
        let decisions = Arc::new(allow_decisions);
        let mut a = with_enforcement_session(
            7,
            admitted(Admission::Known),
            decisions.clone(),
            Some(hub.clone()),
        );
        let mut b =
            with_enforcement_session(8, admitted(Admission::Known), decisions, Some(hub.clone()));
        for h in [&mut a, &mut b] {
            h.confirm();
            h.settle().await;
            let _ = h.received().await;
            h.log.take();
        }
        tokio::join!(
            a.send(ControllerMsg::Mic { enabled: true }),
            b.send(ControllerMsg::Mic { enabled: true }),
        );
        let mut a_messages = Vec::new();
        let mut b_messages = Vec::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        let winner_is_a = loop {
            a_messages.extend(a.received().await);
            b_messages.extend(b.received().await);
            let a_won = a
                .log
                .snapshot()
                .contains(&Call::Request(Request::Mic(true)));
            let b_won = b
                .log
                .snapshot()
                .contains(&Call::Request(Request::Mic(true)));
            let a_refused = mic_refusal(&a_messages, ReasonCode::ModuleBusy);
            let b_refused = mic_refusal(&b_messages, ReasonCode::ModuleBusy);
            assert!(
                !(a_won && b_won),
                "two Exclusive mic leases were granted at once"
            );
            if a_won && b_refused {
                break true;
            }
            if b_won && a_refused {
                break false;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "concurrent mic requests did not settle: a={:?} b={:?} a_messages={a_messages:?} b_messages={b_messages:?}",
                a.log.snapshot(),
                b.log.snapshot()
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        };
        let holder = hub.exclusive_arbiter().holder("media.mic").unwrap();
        assert_eq!(holder.session_id, if winner_is_a { 7 } else { 8 });
        assert_eq!(
            holder.arrival_seq, 1,
            "the first queued arrival receives the first monotonic sequence"
        );
        assert_eq!(
            hub.exclusive_arbiter().last_arrival_seq(),
            2,
            "both arrivals are sequenced at the host receive queue"
        );
        let (winner, loser) = if winner_is_a {
            (&mut a, &mut b)
        } else {
            (&mut b, &mut a)
        };
        assert!(
            !winner
                .log
                .snapshot()
                .contains(&Call::Request(Request::Mic(false))),
            "the winning controller is not preempted"
        );
        winner.log.take();
        loser.log.take();
        winner.send(ControllerMsg::Mic { enabled: false }).await;
        winner.settle().await;
        assert!(
            winner
                .log
                .take()
                .contains(&Call::Request(Request::Mic(false)))
        );
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
        loser.send(ControllerMsg::Mic { enabled: true }).await;
        loser.settle().await;
        assert!(
            loser
                .log
                .take()
                .contains(&Call::Request(Request::Mic(true)))
        );
        let next = hub.exclusive_arbiter().holder("media.mic").unwrap();
        assert_eq!(next.session_id, if winner_is_a { 8 } else { 7 });
        assert_eq!(next.arrival_seq, 3);
        drop(a.to_host);
        drop(b.to_host);
        assert!(a.task.await.unwrap().is_ok());
        assert!(b.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn normal_mid_session_mic_toggle_keeps_core_session_and_rechecks_snapshot() {
        for mode in [SessionMode::Desktop, ext()] {
            use std::sync::atomic::{AtomicBool, Ordering};
            let deny = Arc::new(AtomicBool::new(false));
            let decision_flag = deny.clone();
            let hub = Arc::new(EnforcementHub::new());
            let decisions: Arc<dyn Fn(u64, &str) -> Decision + Send + Sync> =
                Arc::new(move |_, module| {
                    if module == "media.mic" && decision_flag.load(Ordering::SeqCst) {
                        Decision::deny(ReasonCode::PolicyDenied)
                    } else {
                        allow_unconstrained()
                    }
                });
            let mut h = with_enforcement_session(
                7,
                Admitted {
                    mode,
                    ..admitted(Admission::Known)
                },
                decisions,
                Some(hub.clone()),
            );
            h.confirm();
            h.settle().await;
            let _ = h.received().await;
            h.log.take();

            h.send(ControllerMsg::Mic { enabled: true }).await;
            h.settle().await;
            assert!(h.log.take().contains(&Call::Request(Request::Mic(true))));
            assert_eq!(
                hub.exclusive_arbiter()
                    .holder("media.mic")
                    .unwrap()
                    .session_id,
                7
            );
            h.send(ControllerMsg::Settings(fast())).await;
            h.settle().await;
            assert!(
                h.log
                    .take()
                    .contains(&Call::Request(Request::Settings(fast().sanitized())))
            );

            h.send(ControllerMsg::Mic { enabled: false }).await;
            h.settle().await;
            let log = h.log.take();
            assert!(log.contains(&Call::Request(Request::Mic(false))));
            assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
            // Audio handover stops on release and resumes only after re-acquisition.
            h.express.mic(vec![9, 9]);
            assert!(
                !h.log.snapshot().contains(&Call::Mic(vec![9, 9])),
                "{mode:?} released mic must not receive audio"
            );
            h.send(ControllerMsg::Settings(fast())).await;
            h.settle().await;
            assert!(
                h.log
                    .take()
                    .contains(&Call::Request(Request::Settings(fast().sanitized())))
            );

            // Re-acquisition re-evaluates the module snapshot judgment.
            deny.store(true, Ordering::SeqCst);
            let _ = h.received().await;
            h.send(ControllerMsg::Mic { enabled: true }).await;
            h.settle().await;
            assert!(
                !h.log
                    .take()
                    .iter()
                    .any(|call| matches!(call, Call::Request(Request::Mic(true)))),
                "{mode:?} policy deny on re-acquisition must not reach the platform"
            );
            let messages = h.received().await;
            assert!(mic_refusal(&messages, ReasonCode::PolicyDenied));
            assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);

            deny.store(false, Ordering::SeqCst);
            h.send(ControllerMsg::Mic { enabled: true }).await;
            h.settle().await;
            assert!(h.log.take().contains(&Call::Request(Request::Mic(true))));
            assert_eq!(
                hub.exclusive_arbiter()
                    .holder("media.mic")
                    .unwrap()
                    .session_id,
                7
            );
            h.express.mic(vec![8, 8]);
            assert!(h.log.take().contains(&Call::Mic(vec![8, 8])));
            assert!(!h.task.is_finished(), "{mode:?} core session stays alive");

            drop(h.to_host);
            assert!(h.task.await.unwrap().is_ok());
            assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
        }
    }

    #[tokio::test]
    async fn module_backed_requests_follow_session_mode_gate_in_host_path() {
        use rete_proto::handshake::ExtensionPosition;
        use rete_proto::session::{Annotation, VirtualDisplaySettings};

        let denied = vec![
            (
                SessionMode::Terminal,
                "media.audio",
                ControllerMsg::Audio { enabled: true },
            ),
            (
                SessionMode::Terminal,
                "display.extension",
                ControllerMsg::Extend { on: true },
            ),
            (
                SessionMode::Terminal,
                "display.extension",
                ControllerMsg::OrientExtension { landscape: true },
            ),
            (
                SessionMode::Terminal,
                "display.extension",
                ControllerMsg::PositionExtension(ExtensionPosition::Left),
            ),
            (
                SessionMode::Terminal,
                "display.privacy",
                ControllerMsg::Privacy { on: true },
            ),
            (
                SessionMode::Terminal,
                "session.annotation",
                ControllerMsg::Annotate {
                    generation: 1,
                    action: Annotation::Clear,
                },
            ),
            (
                SessionMode::Terminal,
                "display.virtual",
                ControllerMsg::VirtualDisplay(VirtualDisplaySettings::default()),
            ),
            (
                SessionMode::Terminal,
                "display.virtual",
                ControllerMsg::VirtualLayout(Vec::new()),
            ),
            (
                SessionMode::Terminal,
                "session.host-mute",
                ControllerMsg::HostMute { on: true },
            ),
            (
                SessionMode::Terminal,
                "media.camera",
                ControllerMsg::Camera { generation: 1 },
            ),
            (
                SessionMode::Terminal,
                "clipboard.text-image",
                ControllerMsg::Clipboard { text: "x".into() },
            ),
            (
                SessionMode::Terminal,
                "app.remote",
                ControllerMsg::Application {
                    id: Some(1),
                    size: None,
                },
            ),
            (
                ext(),
                "display.privacy",
                ControllerMsg::Privacy { on: true },
            ),
            (
                ext(),
                "session.annotation",
                ControllerMsg::Annotate {
                    generation: 1,
                    action: Annotation::Clear,
                },
            ),
            (
                ext(),
                "display.virtual",
                ControllerMsg::VirtualDisplay(VirtualDisplaySettings::default()),
            ),
            (
                ext(),
                "display.virtual",
                ControllerMsg::VirtualLayout(Vec::new()),
            ),
            (
                ext(),
                "media.camera",
                ControllerMsg::Camera { generation: 1 },
            ),
            (
                ext(),
                "app.remote",
                ControllerMsg::Application {
                    id: Some(1),
                    size: None,
                },
            ),
            (
                SessionMode::Application,
                "media.audio",
                ControllerMsg::Audio { enabled: true },
            ),
            (
                SessionMode::Application,
                "display.extension",
                ControllerMsg::Extend { on: true },
            ),
            (
                SessionMode::Application,
                "display.privacy",
                ControllerMsg::Privacy { on: true },
            ),
            (
                SessionMode::Application,
                "session.annotation",
                ControllerMsg::Annotate {
                    generation: 1,
                    action: Annotation::Clear,
                },
            ),
            (
                SessionMode::Application,
                "display.virtual",
                ControllerMsg::VirtualDisplay(VirtualDisplaySettings::default()),
            ),
        ];
        for (mode, module, msg) in denied {
            let mut h = with_intro(Admitted {
                mode,
                ..admitted(Admission::Known)
            });
            h.confirm();
            h.settle().await;
            let _ = h.received().await;
            h.log.take();
            h.send(msg).await;
            h.settle().await;
            assert!(
                h.log.take().is_empty(),
                "{mode:?} {module} request must not reach the platform"
            );
            let messages = h.received().await;
            assert!(
                messages.iter().any(|message| matches!(
                    message,
                    HostMsg::ModuleRefusal(ModuleRefusal {
                        extension_id,
                        subsession_id: 0,
                        terminal_id: 0,
                        reason,
                    }) if Some(*extension_id) == module_extension_id(module)
                        && *reason == ReasonCode::SessionModeForbidden.as_u8()
                )),
                "{mode:?} {module} must be refused: {messages:?}"
            );
            drop(h.to_host);
            assert!(h.task.await.unwrap().is_ok());
        }

        let allowed = vec![
            (
                SessionMode::Desktop,
                ControllerMsg::Audio { enabled: true },
                Request::Audio(true),
            ),
            (
                SessionMode::ViewOnly,
                ControllerMsg::Audio { enabled: true },
                Request::Audio(true),
            ),
            (
                ext(),
                ControllerMsg::Audio { enabled: true },
                Request::Audio(true),
            ),
            (
                SessionMode::Desktop,
                ControllerMsg::Privacy { on: true },
                Request::Privacy(true),
            ),
            (
                ext(),
                ControllerMsg::Extend { on: true },
                Request::Extend(true),
            ),
            (
                SessionMode::Application,
                ControllerMsg::Application {
                    id: Some(1),
                    size: None,
                },
                Request::Application(Some(1)),
            ),
            (
                SessionMode::Application,
                ControllerMsg::Clipboard { text: "x".into() },
                Request::Clipboard("x".into()),
            ),
            (
                ext(),
                ControllerMsg::HostMute { on: true },
                Request::HostMute(true),
            ),
            (
                ext(),
                ControllerMsg::Mic { enabled: true },
                Request::Mic(true),
            ),
        ];
        for (mode, msg, expected) in allowed {
            let mut h = with_intro(Admitted {
                mode,
                ..admitted(Admission::Known)
            });
            h.confirm();
            h.settle().await;
            let _ = h.received().await;
            h.log.take();
            h.send(msg).await;
            h.settle().await;
            assert!(
                h.log.take().contains(&Call::Request(expected)),
                "{mode:?} allowed request must reach the platform"
            );
            let messages = h.received().await;
            assert!(
                !messages
                    .iter()
                    .any(|message| matches!(message, HostMsg::ModuleRefusal(_)))
            );
            drop(h.to_host);
            assert!(h.task.await.unwrap().is_ok());
        }
    }

    #[cfg(not(feature = "test-no-terminal"))]
    #[tokio::test]
    async fn terminal_pending_request_terminates_on_approval_expiry() {
        use rete_module::decision::{ApprovalRequest, Approver, ParamsHash, PeerKeyHash};
        use rete_proto::session::ApprovalNotice;
        use rete_proto::terminal::{TermRequest, TermSize};

        let deadline = unix_now() + 3600;
        let approval = ApprovalRequest {
            approver: Approver::HostUser,
            module: rete_module::manifest::ModuleId::new("terminal"),
            peer: PeerKeyHash::zero(),
            params_hash: ParamsHash::zero(),
            expires_at: deadline,
        };
        let (sink, records) = audit_sink();
        let hub = Arc::new(EnforcementHub::with_audit(sink));
        let decisions = approval.clone();
        let mut h = with_enforcement(
            Admitted {
                mode: SessionMode::Terminal,
                ..admitted(Admission::Known)
            },
            false,
            Arc::new(move |_, module| {
                if module == "terminal" {
                    Decision::pending(decisions.clone())
                } else {
                    Decision::allow(rete_module::constraints::Constraints::unconstrained())
                }
            }),
            Some(hub.clone()),
            None,
        );
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        let open = |id| {
            ControllerMsg::Terminal(Some(TermRequest::Open {
                id,
                size: TermSize { cols: 80, rows: 24 },
                resume: None,
            }))
        };
        h.send(open(1)).await;
        h.settle().await;
        assert!(
            h.log.take().is_empty(),
            "pending terminal must not start before approval"
        );
        let messages = h.received().await;
        let notice = messages
            .iter()
            .find_map(|message| match message {
                HostMsg::ApprovalNotice(notice) => Some(*notice),
                _ => None,
            })
            .expect("pending terminal open must send ApprovalNotice state 0");
        assert_eq!(
            notice,
            ApprovalNotice {
                request_id: notice.request_id,
                extension_id: rete_module::manifest::catalog::extension_id("terminal").unwrap(),
                subsession_id: 0,
                approval_generation: 1,
                terminal_id: 1,
                state: 0,
            }
        );
        assert_ne!(notice.request_id, [0; 16]);

        hub.send(EnforcementSignal::ApprovalExpired {
            session_id: Some(7),
            module: "terminal".to_owned(),
            now: deadline,
        });
        // PRD-2 standalone diagram: a detailed Deny ends the standalone
        // terminal session after sending the detailed refusal.
        let messages = h
            .until(|message| matches!(message, HostMsg::ModuleRefusal(_)))
            .await;
        assert!(messages.iter().any(|message| matches!(
            message,
            HostMsg::ApprovalNotice(ApprovalNotice {
                state: 3,
                approval_generation: 2,
                terminal_id: 1,
                request_id,
                extension_id,
                subsession_id: 0,
            }) if *request_id == notice.request_id
                && Some(*extension_id)
                    == rete_module::manifest::catalog::extension_id("terminal")
        )));
        assert!(messages.iter().any(|message| matches!(
            message,
            HostMsg::ModuleRefusal(ModuleRefusal {
                terminal_id: 1,
                reason,
                ..
            }) if *reason == ReasonCode::ApprovalDenied.as_u8()
        )));
        let log = h.log.take();
        assert!(log.contains(&Call::ModuleTerminated(
            "terminal".to_owned(),
            ReasonCode::ApprovalDenied
        )));
        let audit = records.lock().unwrap().clone();
        assert_eq!(audit.len(), 1);
        assert_eq!(
            audit[0].exception,
            rete_module::decision::SnapshotExceptionKind::ApprovalExpired
        );
        assert_eq!(audit[0].reason, ReasonCode::ApprovalDenied);
        assert_eq!(audit[0].kind, rete_module::audit::AuditEventKind::Approval);
        h.ended_ok().await;
        drop(h.to_host);
    }

    #[tokio::test]
    async fn module_termination_hook_error_does_not_end_core_session() {
        let (sink, records) = audit_sink();
        let hub = Arc::new(EnforcementHub::with_audit(sink));
        let mut h = with_enforcement_impl(
            admitted(Admission::Known),
            false,
            Arc::new(
                |_, _| Decision::allow(rete_module::constraints::Constraints::unconstrained()),
            ),
            Some(hub.clone()),
            None,
            true,
        );
        activate_mic(&mut h).await;
        hub.send(EnforcementSignal::LocalRuntimeDisabled {
            session_id: Some(7),
            module: "media.mic".to_owned(),
            now: unix_now(),
        });
        h.settle().await;
        assert!(h.log.take().contains(&Call::ModuleTerminated(
            "media.mic".to_owned(),
            ReasonCode::DisabledLocal
        )));
        assert_eq!(records.lock().unwrap().len(), 1);
        h.send(ControllerMsg::Settings(fast())).await;
        h.settle().await;
        assert!(
            h.log
                .take()
                .contains(&Call::Request(Request::Settings(fast().sanitized())))
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn snapshot_audit_failure_fails_closed_without_ending_core_session() {
        use crate::enforcement::{SnapshotAuditError, SnapshotAuditRecord, SnapshotAuditSink};
        let failing: Arc<dyn SnapshotAuditSink> = Arc::new(|_record: SnapshotAuditRecord| {
            Err(SnapshotAuditError::new("audit disk full"))
        });
        let hub = Arc::new(EnforcementHub::with_audit(failing));
        let mut h = with_enforcement(
            admitted(Admission::Known),
            false,
            Arc::new(
                |_, _| Decision::allow(rete_module::constraints::Constraints::unconstrained()),
            ),
            Some(hub.clone()),
            None,
        );
        activate_mic(&mut h).await;
        hub.send(EnforcementSignal::LocalRuntimeDisabled {
            session_id: Some(7),
            module: "media.mic".to_owned(),
            now: unix_now(),
        });
        h.settle().await;
        let log = h.log.take();
        assert!(log.contains(&Call::ModuleTerminated(
            "media.mic".to_owned(),
            ReasonCode::AuditUnavailable
        )));
        let messages = h.received().await;
        assert!(messages.iter().any(|message| matches!(
            message,
            HostMsg::ModuleRefusal(ModuleRefusal { reason, .. })
                if *reason == ReasonCode::AuditUnavailable.as_u8()
        )));
        h.send(ControllerMsg::Settings(fast())).await;
        h.settle().await;
        assert!(
            h.log
                .take()
                .contains(&Call::Request(Request::Settings(fast().sanitized())))
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn lagged_enforcement_signal_fails_closed_and_keeps_core_session() {
        let (sink, records) = audit_sink();
        let hub = Arc::new(EnforcementHub::with_capacity(1, Some(sink)));
        let mut h = with_enforcement(
            admitted(Admission::Known),
            false,
            Arc::new(
                |_, _| Decision::allow(rete_module::constraints::Constraints::unconstrained()),
            ),
            Some(hub.clone()),
            None,
        );
        activate_mic(&mut h).await;
        for i in 0..4 {
            hub.send(EnforcementSignal::PolicyStale {
                session_id: Some(7),
                state: rete_module::decision::StalePolicyState::Fresh,
                now: unix_now() + i,
            });
        }
        h.settle().await;
        let log = h.log.take();
        assert!(log.contains(&Call::ModuleTerminated(
            "media.mic".to_owned(),
            ReasonCode::PolicyDenied
        )));
        let audit = records.lock().unwrap().clone();
        assert_eq!(audit.len(), 1);
        assert_eq!(
            audit[0].exception,
            rete_module::decision::SnapshotExceptionKind::PolicyImmediateDeny
        );
        assert_eq!(audit[0].reason, ReasonCode::PolicyDenied);
        h.send(ControllerMsg::Settings(fast())).await;
        h.settle().await;
        assert!(
            h.log
                .take()
                .contains(&Call::Request(Request::Settings(fast().sanitized())))
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[cfg(not(feature = "test-no-terminal"))]
    struct FakeShells {
        killed: Arc<AtomicBool>,
        spawned: Arc<AtomicUsize>,
        slow_spawn: Option<usize>,
    }

    #[cfg(not(feature = "test-no-terminal"))]
    struct FakeControl {
        killed: Arc<AtomicBool>,
        exited: Arc<(Mutex<bool>, std::sync::Condvar)>,
    }

    #[cfg(not(feature = "test-no-terminal"))]
    impl FakeShells {
        fn new(slow_spawn: Option<usize>) -> Self {
            Self {
                killed: Default::default(),
                spawned: Default::default(),
                slow_spawn,
            }
        }
    }

    #[cfg(not(feature = "test-no-terminal"))]
    impl PtyControl for FakeControl {
        fn resize(&self, _: TermSize) -> std::io::Result<()> {
            Ok(())
        }
        fn wait(&self) -> Option<i32> {
            let (lock, cvar) = &*self.exited;
            let mut done = lock.lock().unwrap();
            while !*done {
                done = cvar.wait(done).unwrap();
            }
            Some(0)
        }
        fn kill(&self) {
            self.killed.store(true, Ordering::SeqCst);
            let (lock, cvar) = &*self.exited;
            *lock.lock().unwrap() = true;
            cvar.notify_all();
        }
    }

    #[cfg(not(feature = "test-no-terminal"))]
    impl Shells for FakeShells {
        fn spawn(&self, _: TermSize) -> Result<Pty, SpawnError> {
            if self.slow_spawn == Some(self.spawned.fetch_add(1, Ordering::SeqCst)) {
                std::thread::sleep(Duration::from_millis(50));
            }
            let exited = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
            Ok(Pty {
                reader: Box::new(std::io::empty()),
                writer: Box::new(std::io::sink()),
                control: Arc::new(FakeControl {
                    killed: self.killed.clone(),
                    exited,
                }),
            })
        }
    }

    #[cfg(not(feature = "test-no-terminal"))]
    async fn next_term_events(
        rx: &mut LaneReceiver,
        f: impl Fn(&TermEvent) -> bool,
    ) -> Vec<TermEvent> {
        let mut all = Vec::new();
        for _ in 0..500 {
            while let Some(frame) = rx.try_recv() {
                if let Ok(HostMsg::Terminal(Some(event))) =
                    framing::decode_known(&frame[framing::PREFIX..])
                {
                    all.push(event);
                }
            }
            if all.iter().any(&f) {
                return all;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("didn't get the expected terminal event: {all:?}");
    }

    #[cfg(not(feature = "test-no-terminal"))]
    fn terminal_token(messages: &[HostMsg], id: u32) -> rete_proto::terminal::TermToken {
        messages
            .iter()
            .find_map(|message| match message {
                HostMsg::Terminal(Some(TermEvent::Opened {
                    id: opened, token, ..
                })) if *opened == id => Some(*token),
                _ => None,
            })
            .expect("opened event carries a resume token")
    }

    #[cfg(not(feature = "test-no-terminal"))]
    async fn assert_terminal_open_refused(mode: SessionMode) {
        use rete_proto::terminal::TermRequest;

        let mut h = with_intro(Admitted {
            mode,
            ..admitted(Admission::Known)
        });
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        h.send(ControllerMsg::Terminal(Some(TermRequest::Open {
            id: 1,
            size: TermSize { cols: 80, rows: 24 },
            resume: None,
        })))
        .await;
        h.settle().await;
        assert!(
            !h.log
                .take()
                .iter()
                .any(|call| matches!(call, Call::Request(Request::Terminal(_)))),
            "terminal must never reach the platform in {mode:?}"
        );
        let messages = h.received().await;
        assert!(
            messages.iter().any(|message| matches!(
                message,
                HostMsg::Terminal(Some(TermEvent::Failed {
                    id: 1,
                    error: rete_proto::terminal::TermError::Unavailable,
                    ..
                }))
            )),
            "{mode:?} must refuse the terminal open: {messages:?}"
        );
        assert!(
            messages.iter().any(|message| matches!(
                message,
                HostMsg::ModuleRefusal(ModuleRefusal {
                    extension_id,
                    subsession_id: 0,
                    terminal_id: 1,
                    reason,
                }) if *extension_id
                    == rete_module::manifest::catalog::extension_id("terminal").unwrap()
                    && *reason == ReasonCode::SessionModeForbidden.as_u8()
            )),
            "{mode:?} must send ModuleRefusal(session_mode_forbidden): {messages:?}"
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[cfg(not(feature = "test-no-terminal"))]
    #[tokio::test]
    async fn desktop_and_view_only_sessions_refuse_terminal_n7_path() {
        for mode in [SessionMode::Desktop, SessionMode::ViewOnly] {
            assert_terminal_open_refused(mode).await;
        }
    }

    #[cfg(not(feature = "test-no-terminal"))]
    #[tokio::test]
    async fn application_and_extension_sessions_refuse_terminal_requests() {
        for mode in [SessionMode::Application, ext()] {
            assert_terminal_open_refused(mode).await;
        }
    }

    #[cfg(not(feature = "test-no-terminal"))]
    #[tokio::test]
    async fn view_only_downgrade_refuses_terminal_requests() {
        use rete_proto::terminal::TermRequest;

        let mut h = with_intro(Admitted {
            mode: SessionMode::Desktop,
            ..admitted(Admission::Known)
        });
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();

        // Host switches a live Desktop session to view-only after confirmation.
        h.policy.send_replace(true);
        h.settle().await;
        let announced = h.received().await;
        assert!(
            announced.iter().any(|message| matches!(
                message,
                HostMsg::ViewOnly {
                    on: true,
                    locked: true
                }
            )),
            "downgrade must announce view-only: {announced:?}"
        );
        assert!(
            h.log
                .take()
                .contains(&Call::Request(Request::ViewOnly(true))),
            "downgrade must reach the platform"
        );

        h.send(ControllerMsg::Terminal(Some(TermRequest::Open {
            id: 1,
            size: TermSize { cols: 80, rows: 24 },
            resume: None,
        })))
        .await;
        h.settle().await;
        assert!(
            !h.log
                .take()
                .iter()
                .any(|call| matches!(call, Call::Request(Request::Terminal(_)))),
            "a downgraded view-only session must not reach the terminal host"
        );
        let messages = h.received().await;
        assert!(
            messages.iter().any(|message| matches!(
                message,
                HostMsg::Terminal(Some(TermEvent::Failed {
                    id: 1,
                    error: rete_proto::terminal::TermError::Unavailable,
                    ..
                }))
            )),
            "downgraded session must refuse the terminal open: {messages:?}"
        );
        assert!(
            messages.iter().any(|message| matches!(
                message,
                HostMsg::ModuleRefusal(ModuleRefusal {
                    extension_id,
                    subsession_id: 0,
                    terminal_id: 1,
                    reason,
                }) if *extension_id
                    == rete_module::manifest::catalog::extension_id("terminal").unwrap()
                    && *reason == ReasonCode::SessionModeForbidden.as_u8()
            )),
            "downgraded session must send ModuleRefusal(session_mode_forbidden): {messages:?}"
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[cfg(not(feature = "test-no-terminal"))]
    #[tokio::test]
    async fn snapshot_path_local_disable_kills_terminal_shell_and_forbids_resume() {
        use rete_proto::terminal::TermRequest;

        // Reproduce a slow blocking shell spawn on the second terminal so the
        // fixed number of yields does not drain the queue too early.
        let shells = Arc::new(FakeShells::new(Some(1)));
        let killed = shells.killed.clone();
        let host = TermHost::new(shells);
        let (sink, records) = audit_sink();
        let hub = Arc::new(EnforcementHub::with_audit(sink));
        let mut h = with_enforcement(
            Admitted {
                mode: SessionMode::Terminal,
                ..admitted(Admission::Known)
            },
            false,
            Arc::new(
                |_, _| Decision::allow(rete_module::constraints::Constraints::unconstrained()),
            ),
            Some(hub.clone()),
            Some(host.clone()),
        );
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        h.send(ControllerMsg::Terminal(Some(TermRequest::Open {
            id: 1,
            size: TermSize { cols: 80, rows: 24 },
            resume: None,
        })))
        .await;
        let opened = h
            .until(|message| {
                matches!(
                    message,
                    HostMsg::Terminal(Some(TermEvent::Opened { id: 1, .. }))
                )
            })
            .await;
        let token = terminal_token(&opened, 1);
        assert_eq!(host.count(), 1);
        h.send(ControllerMsg::Terminal(Some(TermRequest::DetachAll)))
            .await;
        h.settle().await;
        let _ = h.received().await;
        assert_eq!(host.count(), 1);
        h.send(ControllerMsg::Terminal(Some(TermRequest::Open {
            id: 2,
            size: TermSize { cols: 80, rows: 24 },
            resume: None,
        })))
        .await;
        h.until(|message| {
            matches!(
                message,
                HostMsg::Terminal(Some(TermEvent::Opened { id: 2, .. }))
            )
        })
        .await;
        assert_eq!(host.count(), 2);

        hub.send(EnforcementSignal::LocalRuntimeDisabled {
            session_id: Some(7),
            module: "terminal".to_owned(),
            now: unix_now(),
        });
        // PRD-2 standalone diagram: the detailed policy deny terminates the
        // standalone terminal session after the refusal is delivered.
        let refused = h
            .until(|message| matches!(message, HostMsg::ModuleRefusal(_)))
            .await;
        assert!(killed.load(Ordering::SeqCst));
        assert_eq!(host.count(), 0);
        let log = h.log.take();
        // PRD-3 15.1: the migrated local `remote_terminal` deny reports
        // `policy_denied` on refusals and module hooks.
        assert!(log.contains(&Call::ModuleTerminated(
            "terminal".to_owned(),
            ReasonCode::PolicyDenied
        )));
        for terminal_id in [1, 2] {
            assert!(refused.iter().any(|message| matches!(
                message,
                HostMsg::ModuleRefusal(ModuleRefusal {
                    extension_id,
                    subsession_id: 0,
                    terminal_id: id,
                    reason,
                }) if *extension_id
                    == rete_module::manifest::catalog::extension_id("terminal").unwrap()
                    && *id == terminal_id
                    && *reason == ReasonCode::PolicyDenied.as_u8()
            )));
        }
        let audit = records.lock().unwrap().clone();
        assert_eq!(audit.len(), 1);
        assert_eq!(
            audit[0].exception,
            rete_module::decision::SnapshotExceptionKind::LocalRuntimeDisabled
        );
        // The M0-07 snapshot exception audit reason stays `disabled_local`.
        assert_eq!(audit[0].reason, ReasonCode::DisabledLocal);

        // Resume cannot revive the killed terminal: the host table no longer
        // holds the old token, and the standalone session itself has ended.
        let (out, mut rx, _bulk) = queue::channel();
        let mut stale = host.session(admitted(Admission::Known).key, 8, out);
        stale
            .handle(TermRequest::Open {
                id: 1,
                size: TermSize { cols: 80, rows: 24 },
                resume: Some(Resume { token, offset: 0 }),
            })
            .await;
        let failed =
            next_term_events(&mut rx, |event| matches!(event, TermEvent::Failed { .. })).await;
        assert!(matches!(
            failed[..],
            [TermEvent::Failed {
                id: 1,
                error: rete_proto::terminal::TermError::Expired,
                ..
            }]
        ));
        h.ended_ok().await;
        drop(h.to_host);
    }

    /// Mirrors `host::terminal::set_allowed(false)`: the enforcement signal is
    /// broadcast and `TermHost::kill_all` runs immediately, before the session
    /// task can process the signal. Both open terminals must still produce
    /// per-terminal refusal ids (not a subsession-level id 0) and one audit
    /// record.
    #[cfg(not(feature = "test-no-terminal"))]
    #[tokio::test]
    async fn local_disable_kill_all_before_signal_reports_each_open_terminal_id() {
        use rete_proto::terminal::TermRequest;

        let shells = Arc::new(FakeShells::new(None));
        let killed = shells.killed.clone();
        let host = TermHost::new(shells);
        let (sink, records) = audit_sink();
        let hub = Arc::new(EnforcementHub::with_audit(sink));
        let mut h = with_enforcement(
            Admitted {
                mode: SessionMode::Terminal,
                ..admitted(Admission::Known)
            },
            false,
            Arc::new(
                |_, _| Decision::allow(rete_module::constraints::Constraints::unconstrained()),
            ),
            Some(hub.clone()),
            Some(host.clone()),
        );
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        for id in [1, 2] {
            h.send(ControllerMsg::Terminal(Some(TermRequest::Open {
                id,
                size: TermSize { cols: 80, rows: 24 },
                resume: None,
            })))
            .await;
            h.until(|message| {
                matches!(
                    message,
                    HostMsg::Terminal(Some(TermEvent::Opened { id: opened, .. })) if *opened == id
                )
            })
            .await;
        }
        assert_eq!(host.count(), 2);

        // Same order as the local runtime toggle: broadcast first, then kill
        // synchronously before the session task is polled.
        hub.send(EnforcementSignal::LocalRuntimeDisabled {
            session_id: None,
            module: "terminal".to_owned(),
            now: unix_now(),
        });
        host.kill_all();
        assert!(killed.load(Ordering::SeqCst));
        assert_eq!(host.count(), 0);

        let refused = h
            .until(|message| matches!(message, HostMsg::ModuleRefusal(_)))
            .await;
        let extension_id = rete_module::manifest::catalog::extension_id("terminal").unwrap();
        let terminal_refusals: Vec<u32> = refused
            .iter()
            .filter_map(|message| match message {
                HostMsg::ModuleRefusal(ModuleRefusal {
                    extension_id: id,
                    terminal_id,
                    reason,
                    ..
                }) if *id == extension_id && *reason == ReasonCode::PolicyDenied.as_u8() => {
                    Some(*terminal_id)
                }
                _ => None,
            })
            .collect();
        assert_eq!(
            terminal_refusals,
            vec![1, 2],
            "every open terminal must be refused by its own id: {refused:?}"
        );
        let log = h.log.take();
        assert!(log.contains(&Call::ModuleTerminated(
            "terminal".to_owned(),
            ReasonCode::PolicyDenied
        )));
        let audit = records.lock().unwrap().clone();
        assert_eq!(audit.len(), 1);
        assert_eq!(
            audit[0].exception,
            rete_module::decision::SnapshotExceptionKind::LocalRuntimeDisabled
        );
        assert_eq!(audit[0].reason, ReasonCode::DisabledLocal);
        h.ended_ok().await;
        drop(h.to_host);
    }

    #[cfg(not(feature = "test-no-terminal"))]
    #[tokio::test]
    async fn policy_immediate_deny_kills_terminal_shell_and_forbids_resume() {
        use rete_proto::terminal::TermRequest;

        let shells = Arc::new(FakeShells::new(None));
        let killed = shells.killed.clone();
        let host = TermHost::new(shells);
        let (sink, records) = audit_sink();
        let hub = Arc::new(EnforcementHub::with_audit(sink));
        let mut h = with_enforcement(
            Admitted {
                mode: SessionMode::Terminal,
                ..admitted(Admission::Known)
            },
            false,
            Arc::new(
                |_, _| Decision::allow(rete_module::constraints::Constraints::unconstrained()),
            ),
            Some(hub.clone()),
            Some(host.clone()),
        );
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        h.send(ControllerMsg::Terminal(Some(TermRequest::Open {
            id: 1,
            size: TermSize { cols: 80, rows: 24 },
            resume: None,
        })))
        .await;
        let opened = h
            .until(|message| {
                matches!(
                    message,
                    HostMsg::Terminal(Some(TermEvent::Opened { id: 1, .. }))
                )
            })
            .await;
        let token = terminal_token(&opened, 1);
        h.send(ControllerMsg::Terminal(Some(TermRequest::DetachAll)))
            .await;
        h.settle().await;
        let _ = h.received().await;
        assert_eq!(host.count(), 1);
        assert!(!killed.load(Ordering::SeqCst));

        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "terminal".to_owned(),
            decision: Decision::deny(ReasonCode::PolicyDenied),
            now: unix_now(),
        });
        // PRD-2 standalone diagram: the detailed policy deny terminates the
        // standalone terminal session after the refusal is delivered.
        let refused = h
            .until(|message| matches!(message, HostMsg::ModuleRefusal(_)))
            .await;
        assert!(killed.load(Ordering::SeqCst));
        assert_eq!(host.count(), 0);
        let log = h.log.take();
        assert!(log.contains(&Call::ModuleTerminated(
            "terminal".to_owned(),
            ReasonCode::PolicyDenied
        )));
        assert!(refused.iter().any(|message| matches!(
            message,
            HostMsg::ModuleRefusal(ModuleRefusal {
                extension_id,
                subsession_id: 0,
                terminal_id: 1,
                reason,
            }) if *extension_id
                == rete_module::manifest::catalog::extension_id("terminal").unwrap()
                && *reason == ReasonCode::PolicyDenied.as_u8()
        )));
        let audit = records.lock().unwrap().clone();
        assert_eq!(audit.len(), 1);
        assert_eq!(
            audit[0].exception,
            rete_module::decision::SnapshotExceptionKind::PolicyImmediateDeny
        );
        assert_eq!(audit[0].reason, ReasonCode::PolicyDenied);

        // Resume cannot revive the killed terminal: the host table no longer
        // holds the old token, and the standalone session itself has ended.
        let (out, mut rx, _bulk) = queue::channel();
        let mut stale = host.session(admitted(Admission::Known).key, 8, out);
        stale
            .handle(TermRequest::Open {
                id: 1,
                size: TermSize { cols: 80, rows: 24 },
                resume: Some(Resume { token, offset: 0 }),
            })
            .await;
        let failed =
            next_term_events(&mut rx, |event| matches!(event, TermEvent::Failed { .. })).await;
        assert!(matches!(
            failed[..],
            [TermEvent::Failed {
                id: 1,
                error: rete_proto::terminal::TermError::Expired,
                ..
            }]
        ));
        h.ended_ok().await;
        drop(h.to_host);
    }

    #[tokio::test]
    async fn terminal_session_captures_snapshot_and_policy_deny_terminates_it() {
        let (sink, records) = audit_sink();
        let hub = Arc::new(EnforcementHub::with_audit(sink));
        let decisions = Arc::new(|_: u64, module: &str| {
            if module == "terminal" {
                Decision::deny(ReasonCode::PolicyDenied)
            } else {
                Decision::allow(rete_module::constraints::Constraints::unconstrained())
            }
        });
        let mut h = with_enforcement(
            Admitted {
                mode: SessionMode::Terminal,
                ..admitted(Admission::Known)
            },
            false,
            decisions,
            Some(hub),
            None,
        );
        h.confirm();
        h.settle().await;
        let log = h.log.take();
        assert!(log.contains(&Call::ModuleTerminated(
            "terminal".to_owned(),
            ReasonCode::PolicyDenied
        )));
        let messages = h
            .until(|message| matches!(message, HostMsg::ModuleRefusal(_)))
            .await;
        assert!(
            messages.iter().any(|message| matches!(
                message,
                HostMsg::ModuleRefusal(ModuleRefusal {
                    extension_id,
                    subsession_id: 0,
                    terminal_id: 0,
                    reason,
                }) if Some(*extension_id)
                    == rete_module::manifest::catalog::extension_id("terminal")
                    && *reason == ReasonCode::PolicyDenied.as_u8()
            )),
            "policy deny must refuse the standalone terminal with policy_denied: {messages:?}"
        );
        let audit = records.lock().unwrap().clone();
        assert_eq!(audit.len(), 1);
        assert_eq!(
            audit[0].exception,
            rete_module::decision::SnapshotExceptionKind::PolicyImmediateDeny
        );
        // The initial detailed deny closes the standalone terminal session.
        h.ended_ok().await;
        drop(h.to_host);
    }

    #[cfg(not(feature = "test-no-terminal"))]
    #[tokio::test]
    async fn approval_expiry_terminates_active_allow_terminal_session() {
        let deadline = unix_now() + 3600;
        let approval = rete_module::decision::ApprovalRequest {
            approver: rete_module::decision::Approver::HostUser,
            module: rete_module::manifest::ModuleId::new("terminal"),
            peer: rete_module::decision::PeerKeyHash::zero(),
            params_hash: rete_module::decision::ParamsHash::zero(),
            expires_at: deadline,
        };
        let (sink, records) = audit_sink();
        let hub = Arc::new(EnforcementHub::with_audit(sink));
        let pending = approval;
        let mut h = with_enforcement(
            Admitted {
                mode: SessionMode::Terminal,
                ..admitted(Admission::Known)
            },
            false,
            Arc::new(move |_, module| {
                if module == "terminal" {
                    Decision::pending(pending.clone())
                } else {
                    allow_unconstrained()
                }
            }),
            Some(hub.clone()),
            None,
        );
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();

        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "terminal".to_owned(),
            decision: allow_unconstrained(),
            now: unix_now(),
        });
        h.settle().await;
        hub.send(EnforcementSignal::ApprovalExpired {
            session_id: Some(7),
            module: "terminal".to_owned(),
            now: deadline,
        });
        let messages = h
            .until(|message| matches!(message, HostMsg::ModuleRefusal(_)))
            .await;
        assert!(messages.iter().any(|message| matches!(
            message,
            HostMsg::ModuleRefusal(ModuleRefusal {
                extension_id,
                subsession_id: 0,
                terminal_id: 0,
                reason,
            }) if Some(*extension_id)
                == rete_module::manifest::catalog::extension_id("terminal")
                && *reason == ReasonCode::ApprovalDenied.as_u8()
        )));
        let log = h.log.take();
        assert!(log.contains(&Call::ModuleTerminated(
            "terminal".to_owned(),
            ReasonCode::ApprovalDenied
        )));
        let audit = records.lock().unwrap().clone();
        assert_eq!(audit.len(), 1);
        assert_eq!(
            audit[0].exception,
            rete_module::decision::SnapshotExceptionKind::ApprovalExpired
        );
        assert_eq!(audit[0].reason, ReasonCode::ApprovalDenied);
        assert_eq!(audit[0].kind, rete_module::audit::AuditEventKind::Approval);
        h.ended_ok().await;
        drop(h.to_host);
    }

    #[tokio::test]
    async fn terminal_session_non_policy_detailed_deny_ends_it() {
        let (sink, records) = audit_sink();
        let hub = Arc::new(EnforcementHub::with_audit(sink));
        let decisions = Arc::new(|_: u64, module: &str| {
            if module == "terminal" {
                Decision::deny(ReasonCode::ApprovalDenied)
            } else {
                Decision::allow(rete_module::constraints::Constraints::unconstrained())
            }
        });
        let mut h = with_enforcement(
            Admitted {
                mode: SessionMode::Terminal,
                ..admitted(Admission::Known)
            },
            false,
            decisions,
            Some(hub),
            None,
        );
        h.confirm();
        let messages = h
            .until(|message| matches!(message, HostMsg::ModuleRefusal(_)))
            .await;
        assert!(messages.iter().any(|message| matches!(
            message,
            HostMsg::ModuleRefusal(ModuleRefusal {
                extension_id,
                subsession_id: 0,
                terminal_id: 0,
                reason,
            }) if Some(*extension_id)
                == rete_module::manifest::catalog::extension_id("terminal")
                && *reason == ReasonCode::ApprovalDenied.as_u8()
        )));
        assert!(h.log.take().contains(&Call::ModuleTerminated(
            "terminal".to_owned(),
            ReasonCode::ApprovalDenied
        )));
        assert!(records.lock().unwrap().is_empty());
        h.ended_ok().await;
        drop(h.to_host);
    }

    #[tokio::test]
    async fn view_only_accepts_media_but_no_control_requests() {
        let mut h = with_intro(Admitted {
            mode: SessionMode::ViewOnly,
            privacy: true, // 即使控制端在握手里要求防窥也不执行。
            ..admitted(Admission::Known)
        });
        h.confirm();
        h.settle().await;
        for msg in [
            ControllerMsg::Input {
                t: 0,
                events: click(),
            },
            ControllerMsg::Clipboard { text: "hi".into() },
            ControllerMsg::Privacy { on: true },
            ControllerMsg::HostMute { on: true },
            ControllerMsg::Extend { on: true },
            ControllerMsg::OrientExtension { landscape: false },
            ControllerMsg::PositionExtension(rete_proto::handshake::ExtensionPosition::Left),
            ControllerMsg::VirtualDisplay(Default::default()),
            ControllerMsg::VirtualLayout(vec![]),
            ControllerMsg::Mic { enabled: true },
            ControllerMsg::Camera { generation: 1 },
            ControllerMsg::Annotate {
                generation: 1,
                action: rete_proto::session::Annotation::Clear,
            },
            ControllerMsg::Application {
                id: Some(7),
                size: None,
            },
            ControllerMsg::Application {
                id: Some(7),
                size: Some([800, 600]),
            },
            ControllerMsg::SelectDisplay { index: 1 },
            ControllerMsg::Settings(fast()),
            ControllerMsg::Audio { enabled: false },
            ControllerMsg::RequestKeyframe {
                stream: 0,
                after: 3,
            },
        ] {
            h.send(msg).await;
        }
        h.settle().await;
        assert_eq!(
            h.log.take(),
            [
                Call::Start(Start {
                    settings: QualitySettings::default(),
                    audio: true,
                    view: Vec::new(),
                    privacy: false,
                }),
                Call::Confirmed,
                Call::Started,
                Call::Request(Request::View(vec![StreamView::display(1)])),
                Call::Request(Request::Settings(fast().sanitized())),
                Call::Request(Request::Audio(false)),
                Call::Request(Request::Keyframe(Some((0, 3)))),
            ]
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn viewer_switches_in_place_but_host_has_the_last_word() {
        let mut h = session(Admission::Known);
        assert!(matches!(
            strip_file_transfer_notices(h.received().await)[..],
            [HostMsg::ViewOnly {
                on: false,
                locked: false
            }]
        ));
        h.log.take();
        for on in [true, false] {
            h.send(ControllerMsg::ViewOnly { on }).await;
            h.send(ControllerMsg::Input {
                t: 0,
                events: click(),
            })
            .await;
            assert!(matches!(
                strip_file_transfer_notices(h.received().await)[..],
                [HostMsg::ViewOnly { on: got, locked: false }] if got == on
            ));
            let mut expected = vec![Call::Request(Request::ViewOnly(on))];
            if !on {
                expected.push(Call::Request(Request::Input(click())));
            }
            assert_eq!(h.log.take(), expected);
        }
        h.policy.send_replace(true);
        assert!(matches!(
            strip_file_transfer_notices(h.received().await)[..],
            [HostMsg::ViewOnly {
                on: true,
                locked: true
            }]
        ));
        h.send(ControllerMsg::ViewOnly { on: false }).await;
        h.send(ControllerMsg::Clipboard {
            text: "blocked".into(),
        })
        .await;
        h.send(ControllerMsg::Input {
            t: 0,
            events: click(),
        })
        .await;
        h.send(ControllerMsg::Audio { enabled: true }).await;
        assert!(matches!(
            strip_file_transfer_notices(h.received().await)[..],
            [HostMsg::ViewOnly {
                on: true,
                locked: true
            }]
        ));
        assert_eq!(
            h.log.take(),
            [
                Call::Request(Request::ViewOnly(true)),
                Call::Request(Request::Audio(true))
            ]
        );
        h.policy.send_replace(false);
        assert!(matches!(
            strip_file_transfer_notices(h.received().await)[..],
            [HostMsg::ViewOnly {
                on: true,
                locked: false
            }]
        ));
        h.send(ControllerMsg::ViewOnly { on: false }).await;
        h.settle().await;
        assert_eq!(h.log.take(), [Call::Request(Request::ViewOnly(false))]);
    }

    #[tokio::test]
    async fn restricting_control_closes_non_desktop_sessions() {
        let mut h = with_intro(Admitted {
            mode: SessionMode::Application,
            ..admitted(Admission::Known)
        });
        h.confirm();
        h.settle().await;
        h.policy.send_replace(true);
        assert!(matches!(
            strip_file_transfer_notices(h.received().await)[..],
            [HostMsg::Bye(ByeReason::Kicked)]
        ));
    }

    #[tokio::test]
    async fn requests_reach_the_platform_and_pings_are_answered() {
        let mut h = session(Admission::Paired);
        // Start the platform session and hand over confirmation only after Confirm
        h.settle().await;
        h.datagram(ControllerDatagram::Ping { t: 5, pacing: None });
        h.send(ControllerMsg::Input {
            t: 0,
            events: click(),
        })
        .await;
        // 空的一批输入不交给平台
        h.send(ControllerMsg::Input {
            t: 0,
            events: vec![],
        })
        .await;
        h.send(ControllerMsg::Settings(fast())).await;
        h.datagram(ControllerDatagram::Ack {
            seq: 3,
            arrived: 9,
            stream: 0,
        });
        h.send(ControllerMsg::Clipboard {
            text: "x".repeat(MAX_CLIPBOARD_TEXT + 1),
        })
        .await;
        h.send(ControllerMsg::Clipboard { text: "hi".into() }).await;
        h.events.send(9).await.unwrap();
        assert!(matches!(
            strip_file_transfer_notices(h.received().await)[..],
            [HostMsg::ViewOnly {
                on: false,
                locked: false
            }]
        ));
        assert_eq!(*h.pongs.lock().unwrap(), [5]);
        let mut log = h.log.take();
        // Platform events and video acks delivered directly by the reader task may interleave with other controller messages
        for c in [Call::Confirmed, Call::Event(9), Call::Ack(3, 9)] {
            remove(&mut log, c);
        }
        assert_eq!(
            log,
            [
                Call::Start(Start {
                    settings: QualitySettings::default(),
                    audio: true,
                    view: Vec::new(),
                    privacy: false,
                }),
                Call::Started,
                Call::Request(Request::Input(click())),
                Call::Request(Request::Settings(fast().sanitized())),
                Call::Request(Request::Clipboard("hi".into())),
            ]
        );
        // 控制端断开：正常结束
        drop(h.to_host);
        assert!((&mut h.task).await.unwrap().is_ok());
    }

    /// Pure pre-warm may run before Confirm without starting any platform side effect; Start/Confirmed still wait for Confirm.
    #[tokio::test]
    async fn pure_prewarm_runs_before_confirmation_without_side_effects() {
        let mut h = with_intro_options(admitted(Admission::Known), true);
        h.settle().await;
        assert_eq!(h.log.take(), [Call::Prewarm]);
        h.confirm();
        h.settle().await;
        assert_eq!(
            h.log.take(),
            [
                Call::Start(Start {
                    settings: QualitySettings::default(),
                    audio: true,
                    view: Vec::new(),
                    privacy: false,
                }),
                Call::Confirmed,
                Call::Started,
            ]
        );
    }

    /// No platform-side work before Confirm: no capture/encoding (Start), no privacy curtain or controller display (Confirmed),
    /// no direct path (Started), no mic sink, and no controller requests. After Confirm the order is Start -> Confirmed -> Started.
    #[tokio::test]
    async fn nothing_starts_before_the_confirmation() {
        let mut h = with_intro(Admitted {
            privacy: true,
            ..admitted(Admission::Known)
        });
        h.settle().await;
        assert!(h.log.take().is_empty());
        // Controller messages/mic packets arriving before confirmation (e.g. sent right after a replayed handshake) are not executed or passed to the platform
        for msg in [
            ControllerMsg::Privacy { on: true },
            ControllerMsg::Mic { enabled: true },
            ControllerMsg::Camera { generation: 1 },
        ] {
            h.send(msg).await;
        }
        h.express.mic(vec![1, 2]);
        h.settle().await;
        assert!(h.log.take().is_empty());
        assert!(h.received().await.is_empty());

        h.confirm();
        h.settle().await;
        let log = h.log.take();
        assert_eq!(
            log,
            [
                Call::Start(Start {
                    settings: QualitySettings::default(),
                    audio: true,
                    view: Vec::new(),
                    privacy: true,
                }),
                Call::Confirmed,
                Call::Started,
                Call::Request(Request::Privacy(true)),
                Call::Request(Request::Mic(true)),
                Call::Request(Request::Camera(1)),
            ]
        );
        // The mic sink is also attached only after confirmation: packets received before confirmation are dropped, later packets go to the platform
        h.express.mic(vec![3]);
        assert_eq!(h.log.take(), [Call::Mic(vec![3])]);
    }

    /// Host switched to view-only during the handshake: do not call Request::ViewOnly on the platform before Start; compute Start privacy as view-only,
    /// then apply the mode change, and finally Confirmed.
    #[tokio::test]
    async fn policy_change_to_view_only_during_handshake_applies_after_start() {
        let mut h = with_intro(admitted(Admission::Known));
        h.settle().await;
        h.policy.send_replace(true);
        h.settle().await;
        assert!(h.log.take().is_empty());

        h.confirm();
        h.settle().await;
        assert_eq!(
            h.log.take(),
            [
                Call::Start(Start {
                    settings: QualitySettings::default(),
                    audio: true,
                    view: Vec::new(),
                    privacy: false,
                }),
                Call::Request(Request::ViewOnly(true)),
                Call::Confirmed,
                Call::Started,
            ]
        );
        assert!(matches!(
            strip_file_transfer_notices(h.received().await)[..],
            [HostMsg::ViewOnly {
                on: true,
                locked: true
            }]
        ));
    }

    /// Intro privacy reaches the platform only with Start after Confirm, and curtain application (Confirmed) follows Start;
    /// View-only sessions do not apply intro privacy either (regression: privacy is not an earlier DoS entry).
    #[tokio::test]
    async fn privacy_is_applied_only_after_confirmation() {
        let mut h = with_intro(Admitted {
            privacy: true,
            ..admitted(Admission::Known)
        });
        h.settle().await;
        assert!(
            !h.log
                .take()
                .iter()
                .any(|c| matches!(c, Call::Start(_) | Call::Confirmed))
        );
        h.confirm();
        h.settle().await;
        assert_eq!(
            h.log.take(),
            [
                Call::Start(Start {
                    settings: QualitySettings::default(),
                    audio: true,
                    view: Vec::new(),
                    privacy: true,
                }),
                Call::Confirmed,
                Call::Started,
            ]
        );
        // A privacy request arriving before Confirm does not reach the platform; it reaches the platform only after Confirm
        let mut h = with_intro(Admitted {
            privacy: true,
            ..admitted(Admission::Known)
        });
        h.send(ControllerMsg::Privacy { on: false }).await;
        h.settle().await;
        assert!(h.log.take().is_empty());
        h.confirm();
        h.settle().await;
        assert_eq!(
            h.log.take(),
            [
                Call::Start(Start {
                    settings: QualitySettings::default(),
                    audio: true,
                    view: Vec::new(),
                    privacy: true,
                }),
                Call::Confirmed,
                Call::Started,
                Call::Request(Request::Privacy(false)),
            ]
        );

        // View-only: intro privacy is not applied, and Confirmed still runs only after Confirm
        let mut h = with_intro(Admitted {
            mode: SessionMode::ViewOnly,
            privacy: true,
            ..admitted(Admission::Known)
        });
        h.settle().await;
        assert!(h.log.take().is_empty());
        h.confirm();
        h.settle().await;
        assert_eq!(
            h.log.take(),
            [
                Call::Start(Start {
                    settings: QualitySettings::default(),
                    audio: true,
                    view: Vec::new(),
                    privacy: false,
                }),
                Call::Confirmed,
                Call::Started,
            ]
        );
    }

    /// 等不到确认（重放的握手消息）：会话结束，不显示；读任务没等到确认就结束了也一样
    #[tokio::test(start_paused = true)]
    async fn no_confirmation_ends_the_session() {
        let h = unconfirmed(Admission::Known);
        let err = h.task.await.unwrap().unwrap_err();
        assert!(err.to_string().contains("confirm"), "{err}");
        assert!(!h.log.take().contains(&Call::Confirmed));

        let mut h = unconfirmed(Admission::Known);
        h.settle().await;
        drop(h.confirm.take());
        assert!((&mut h.task).await.unwrap().is_ok());
        assert!(!h.log.take().contains(&Call::Confirmed));
    }

    /// 控制端要看的显示器：不存在的、重复的去掉，最多能发几路就几路；一个都不剩（或者没说）就看主显示器
    #[test]
    fn views_resolve_against_the_displays() {
        let v = |ds: &[u8]| {
            ds.iter()
                .copied()
                .map(StreamView::display)
                .collect::<Vec<_>>()
        };
        assert_eq!(resolve_view(&v(&[2, 0]), 3, 4), v(&[2, 0]));
        assert_eq!(resolve_view(&v(&[2, 7, 2, 1]), 3, 4), v(&[2, 1]));
        assert_eq!(resolve_view(&v(&[0, 1, 2]), 3, 2), v(&[0, 1]));
        // 只能发一路（0 也当作 1）
        assert_eq!(resolve_view(&v(&[1, 0]), 3, 0), v(&[1]));
        assert_eq!(resolve_view(&[], 3, 4), v(&[0]));
        assert_eq!(resolve_view(&v(&[9]), 3, 4), v(&[0]));
        assert_eq!(resolve_view(&v(&[0]), 0, 4), v(&[]));
        // 每一路的大小跟着它走
        let sized = [StreamView {
            display: 1,
            max_short: 720,
        }];
        assert_eq!(resolve_view(&sized, 2, 4), sized);
    }

    /// 桌面版的确认按路交给那一路的码率控制；没有的路不管
    #[test]
    fn flows_route_acks_by_stream() {
        let flows = Flows::default();
        let seq = flows.get(1).unwrap().sent(1000);
        assert_eq!(flows.get(1).unwrap().inflight_for_test(), 1);
        flows.ack(0, seq, 5);
        assert_eq!(flows.get(1).unwrap().inflight_for_test(), 1);
        flows.ack(1, seq, 5);
        assert_eq!(flows.get(1).unwrap().inflight_for_test(), 0);
        flows.ack(rete_proto::MAX_STREAMS, seq, 5);
        assert!(flows.get(rete_proto::MAX_STREAMS).is_none());
        assert!(!flows.lost(rete_proto::MAX_STREAMS, 0));
    }

    struct RecordingFilePeer(mpsc::UnboundedSender<rete_proto::files::FileMsg>);

    impl crate::files::Peer for RecordingFilePeer {
        fn send(&self, msg: rete_proto::files::FileMsg) -> bool {
            self.0.send(msg).is_ok()
        }
    }

    async fn test_remote_offer(
        clip: u32,
    ) -> (
        crate::files::RemoteOffer,
        mpsc::UnboundedReceiver<rete_proto::files::FileMsg>,
    ) {
        let (client, _server) = crate::tests::quic_pair().await;
        let (tx, rx) = mpsc::unbounded_channel();
        let (files, _accept) = crate::files::Files::deferred(
            7,
            crate::paths::Paths::new(client),
            crate::secure::FileKeys::test_pair().0,
            None,
            RecordingFilePeer(tx),
            mpsc::unbounded_channel().1,
        );
        let offer = files
            .handle(rete_proto::files::FileMsg::Offer {
                clip,
                items: vec![rete_proto::files::FileEntry {
                    path: vec!["a.txt".into()],
                    kind: rete_proto::files::FileKind::File,
                    size: 1,
                    mtime: None,
                    target: None,
                }],
                png: false,
            })
            .expect("valid remote file offer");
        (offer, rx)
    }

    fn has_file_ready(
        rx: &mut mpsc::UnboundedReceiver<rete_proto::files::FileMsg>,
        clip: u32,
    ) -> bool {
        loop {
            match rx.try_recv() {
                Ok(rete_proto::files::FileMsg::Ready { clip: got }) if got == clip => {
                    return true;
                }
                Ok(_) => continue,
                Err(_) => return false,
            }
        }
    }

    fn clipboard_files_refusal(messages: &[HostMsg], reason: ReasonCode) -> bool {
        messages.iter().any(|message| {
            matches!(
                message,
                HostMsg::ModuleRefusal(ModuleRefusal {
                    extension_id: 11,
                    subsession_id: 0,
                    terminal_id: 0,
                    reason: wire,
                }) if *wire == reason.as_u8()
            )
        })
    }

    fn clipboard_files_decision(
        decision: Decision,
    ) -> (
        Harness,
        Arc<EnforcementHub>,
        Arc<Mutex<Vec<crate::enforcement::SnapshotAuditRecord>>>,
    ) {
        let (sink, records) = audit_sink();
        let hub = Arc::new(EnforcementHub::with_audit(sink));
        let decisions = decision;
        let h = with_enforcement(
            admitted(Admission::Known),
            false,
            Arc::new(move |_, module| {
                if module == "clipboard.files" {
                    decisions.clone()
                } else {
                    allow_unconstrained()
                }
            }),
            Some(hub.clone()),
            None,
        );
        (h, hub, records)
    }

    #[tokio::test]
    async fn clipboard_files_session_mode_refusal_sends_refusal_and_releases_offer() {
        use rete_proto::handshake::DeviceAction;

        for mode in [
            SessionMode::Terminal,
            SessionMode::ViewOnly,
            SessionMode::DeviceAction(DeviceAction::Shutdown),
            SessionMode::ModuleStandalone,
        ] {
            let mut h = with_intro(Admitted {
                mode,
                ..admitted(Admission::Known)
            });
            h.confirm();
            h.settle().await;
            let _ = h.received().await;
            h.log.take();
            let (offer, mut peer) = test_remote_offer(7).await;
            h.to_host
                .send(Request::ClipboardFiles(offer))
                .await
                .unwrap();
            let messages = h
                .until(|message| matches!(message, HostMsg::ModuleRefusal(_)))
                .await;
            assert!(
                clipboard_files_refusal(&messages, ReasonCode::SessionModeForbidden),
                "{mode:?} must refuse clipboard.files with session_mode_forbidden: {messages:?}"
            );
            assert!(
                has_file_ready(&mut peer, 7),
                "{mode:?} refusal must release the controller offer with Ready"
            );
            assert!(
                !h.log
                    .take()
                    .iter()
                    .any(|call| matches!(call, Call::Request(Request::ClipboardFiles(_)))),
                "{mode:?} refused clipboard.files must not reach the platform"
            );
            assert!(!h.task.is_finished(), "{mode:?} core session stays alive");
            drop(h.to_host);
            assert!(h.task.await.unwrap().is_ok());
        }
    }

    #[tokio::test]
    async fn clipboard_files_reaches_platform_in_declared_modes() {
        for mode in [SessionMode::Desktop, SessionMode::Application, ext()] {
            let mut h = with_intro(Admitted {
                mode,
                ..admitted(Admission::Known)
            });
            h.confirm();
            h.settle().await;
            let _ = h.received().await;
            h.log.take();
            let (offer, mut peer) = test_remote_offer(3).await;
            h.to_host
                .send(Request::ClipboardFiles(offer))
                .await
                .unwrap();
            h.settle().await;
            assert!(
                h.log
                    .take()
                    .iter()
                    .any(|call| matches!(call, Call::Request(Request::ClipboardFiles(_)))),
                "{mode:?} must forward clipboard.files to the platform"
            );
            let messages = h.received().await;
            assert!(
                !messages
                    .iter()
                    .any(|message| matches!(message, HostMsg::ModuleRefusal(_))),
                "{mode:?} allowed clipboard.files must not be refused: {messages:?}"
            );
            assert!(
                !has_file_ready(&mut peer, 3),
                "{mode:?} allowed offer is released by the platform, not the session gate"
            );
            drop(h.to_host);
            assert!(h.task.await.unwrap().is_ok());
        }
    }

    #[tokio::test]
    async fn clipboard_files_policy_deny_and_active_snapshot_audit_host_path() {
        let (mut h, _hub, records) =
            clipboard_files_decision(Decision::deny(ReasonCode::PolicyDenied));
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        let (offer, mut peer) = test_remote_offer(1).await;
        h.to_host
            .send(Request::ClipboardFiles(offer))
            .await
            .unwrap();
        let messages = h
            .until(|message| matches!(message, HostMsg::ModuleRefusal(_)))
            .await;
        assert!(clipboard_files_refusal(&messages, ReasonCode::PolicyDenied));
        assert!(has_file_ready(&mut peer, 1));
        assert!(
            !h.log
                .take()
                .iter()
                .any(|call| matches!(call, Call::Request(Request::ClipboardFiles(_))))
        );
        assert!(records.lock().unwrap().is_empty());
        assert!(!h.task.is_finished());
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());

        // An allowed snapshot is captured, audited and terminated on an
        // immediate policy deny; later offers carry policy_denied.
        let (mut h, hub, records) = clipboard_files_decision(allow_unconstrained());
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        let (offer, _peer) = test_remote_offer(2).await;
        h.to_host
            .send(Request::ClipboardFiles(offer))
            .await
            .unwrap();
        h.settle().await;
        assert!(
            h.log
                .take()
                .iter()
                .any(|call| matches!(call, Call::Request(Request::ClipboardFiles(_))))
        );
        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "clipboard.files".to_owned(),
            decision: Decision::deny(ReasonCode::PolicyDenied),
            now: unix_now(),
        });
        let messages = h
            .until(|message| matches!(message, HostMsg::ModuleRefusal(_)))
            .await;
        assert!(clipboard_files_refusal(&messages, ReasonCode::PolicyDenied));
        let log = h.log.take();
        assert!(log.contains(&Call::ModuleTerminated(
            "clipboard.files".to_owned(),
            ReasonCode::PolicyDenied
        )));
        let audit = records.lock().unwrap().clone();
        assert_eq!(audit.len(), 1);
        assert_eq!(audit[0].module, "clipboard.files");
        assert_eq!(audit[0].reason, ReasonCode::PolicyDenied);
        assert_eq!(
            audit[0].exception,
            rete_module::decision::SnapshotExceptionKind::PolicyImmediateDeny
        );
        assert_eq!(
            audit[0].event,
            rete_module::audit::AuditEventValue::ModuleDenied
        );

        let (refused, mut peer) = test_remote_offer(3).await;
        h.to_host
            .send(Request::ClipboardFiles(refused))
            .await
            .unwrap();
        let messages = h
            .until(|message| matches!(message, HostMsg::ModuleRefusal(_)))
            .await;
        assert!(clipboard_files_refusal(&messages, ReasonCode::PolicyDenied));
        assert!(has_file_ready(&mut peer, 3));
        assert!(!h.task.is_finished());
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn clipboard_files_read_only_blocks_controller_upload_and_keeps_download() {
        let (mut h, _hub, records) = clipboard_files_decision(Decision::allow(
            rete_module::constraints::Constraints::read_only(),
        ));
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        let (offer, mut peer) = test_remote_offer(4).await;
        h.to_host
            .send(Request::ClipboardFiles(offer))
            .await
            .unwrap();
        h.settle().await;
        assert!(has_file_ready(&mut peer, 4));
        assert!(
            !h.log
                .take()
                .iter()
                .any(|call| matches!(call, Call::Request(Request::ClipboardFiles(_)))),
            "DownloadOnly blocks controller->host upload"
        );
        assert!(records.lock().unwrap().is_empty());
        assert!(!h.task.is_finished());
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn clipboard_files_pending_approval_promotes_and_expiry_refuses() {
        use rete_proto::session::ApprovalNotice;

        let deadline = unix_now() + 3600;
        let approval = |expires_at| rete_module::decision::ApprovalRequest {
            approver: rete_module::decision::Approver::HostUser,
            module: rete_module::manifest::ModuleId::new("clipboard.files"),
            peer: rete_module::decision::PeerKeyHash::zero(),
            params_hash: rete_module::decision::ParamsHash::zero(),
            expires_at,
        };

        let (mut h, hub, records) = clipboard_files_decision(Decision::pending(approval(deadline)));
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        let (offer, mut peer) = test_remote_offer(5).await;
        h.to_host
            .send(Request::ClipboardFiles(offer))
            .await
            .unwrap();
        let messages = h
            .until(|message| matches!(message, HostMsg::ApprovalNotice(_)))
            .await;
        let pending = messages
            .iter()
            .find_map(|message| match message {
                HostMsg::ApprovalNotice(notice) => Some(*notice),
                _ => None,
            })
            .expect("pending clipboard.files must send ApprovalNotice state 0");
        assert_eq!(pending.extension_id, 11);
        assert_eq!(pending.subsession_id, 0);
        assert_eq!(pending.approval_generation, 1);
        assert_eq!(pending.terminal_id, 0);
        assert_eq!(pending.state, 0);
        assert_ne!(pending.request_id, [0; 16]);
        assert!(!has_file_ready(&mut peer, 5));
        assert!(
            !h.log
                .take()
                .iter()
                .any(|call| matches!(call, Call::Request(Request::ClipboardFiles(_)))),
            "pending clipboard.files must not reach the platform"
        );

        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "clipboard.files".to_owned(),
            decision: allow_unconstrained(),
            now: unix_now(),
        });
        let messages = h
            .until(|message| matches!(message, HostMsg::ApprovalNotice(_)))
            .await;
        assert!(messages.iter().any(|message| matches!(
            message,
            HostMsg::ApprovalNotice(ApprovalNotice {
                request_id,
                extension_id: 11,
                subsession_id: 0,
                approval_generation: 2,
                terminal_id: 0,
                state: 1,
            }) if *request_id == pending.request_id
        )));
        assert!(
            h.log
                .take()
                .iter()
                .any(|call| matches!(call, Call::Request(Request::ClipboardFiles(_)))),
            "approved clipboard.files offer must reach the platform"
        );
        assert!(records.lock().unwrap().is_empty());
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());

        // Approval expiry sends state 3, refuses with approval_denied, releases
        // the offer and records the snapshot exception audit.
        let (mut h, hub, records) = clipboard_files_decision(Decision::pending(approval(deadline)));
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        let (offer, mut peer) = test_remote_offer(6).await;
        h.to_host
            .send(Request::ClipboardFiles(offer))
            .await
            .unwrap();
        let messages = h
            .until(|message| matches!(message, HostMsg::ApprovalNotice(_)))
            .await;
        let pending = messages
            .iter()
            .find_map(|message| match message {
                HostMsg::ApprovalNotice(notice) => Some(*notice),
                _ => None,
            })
            .expect("pending clipboard.files notice");
        hub.send(EnforcementSignal::ApprovalExpired {
            session_id: Some(7),
            module: "clipboard.files".to_owned(),
            now: deadline,
        });
        let messages = h
            .until(|message| matches!(message, HostMsg::ModuleRefusal(_)))
            .await;
        assert!(clipboard_files_refusal(
            &messages,
            ReasonCode::ApprovalDenied
        ));
        assert!(messages.iter().any(|message| matches!(
            message,
            HostMsg::ApprovalNotice(ApprovalNotice {
                request_id,
                extension_id: 11,
                approval_generation: 2,
                state: 3,
                ..
            }) if *request_id == pending.request_id
        )));
        assert!(has_file_ready(&mut peer, 6));
        let audit = records.lock().unwrap().clone();
        assert_eq!(audit.len(), 1);
        assert_eq!(audit[0].module, "clipboard.files");
        assert_eq!(audit[0].reason, ReasonCode::ApprovalDenied);
        assert_eq!(
            audit[0].exception,
            rete_module::decision::SnapshotExceptionKind::ApprovalExpired
        );
        assert!(!h.task.is_finished());
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn file_transfer_initial_notices_map_policy_decisions() {
        use rete_module::decision::{ApprovalRequest, Approver, ParamsHash, PeerKeyHash};
        use rete_module::manifest::ModuleId;

        let deadline = unix_now() + 3600;
        let cases = vec![
            (allow_unconstrained(), 1u8),
            (
                Decision::allow(rete_module::constraints::Constraints::read_only()),
                2,
            ),
            (Decision::deny(ReasonCode::PolicyDenied), 2),
            (
                Decision::pending(ApprovalRequest {
                    approver: Approver::HostUser,
                    module: ModuleId::new("files.manager"),
                    peer: PeerKeyHash::zero(),
                    params_hash: ParamsHash::zero(),
                    expires_at: deadline,
                }),
                0,
            ),
        ];
        for (decision, expected_state) in cases {
            let closure_decision = decision;
            let mut h = with_enforcement(
                admitted(Admission::Known),
                false,
                Arc::new(move |_, module| {
                    if matches!(module, "files.manager" | "clipboard.files") {
                        closure_decision.clone()
                    } else {
                        allow_unconstrained()
                    }
                }),
                None,
                None,
            );
            h.confirm();
            h.settle().await;
            let messages = h.received().await;
            let notices = file_transfer_notices(&messages);
            assert_eq!(notices.len(), 2, "{notices:?}");
            let mut extension_ids: Vec<u16> = notices.iter().map(|n| n.extension_id).collect();
            extension_ids.sort_unstable();
            assert_eq!(extension_ids, [11, 1003]);
            for notice in notices {
                let expected_id = if notice.extension_id == 1003 {
                    FILES_MANAGER_REQUEST_ID
                } else {
                    CLIPBOARD_FILES_REQUEST_ID
                };
                assert_eq!(notice.request_id, expected_id);
                assert_eq!(notice.subsession_id, 0);
                assert_eq!(notice.approval_generation, 1);
                assert_eq!(notice.terminal_id, 0);
                assert_eq!(notice.state, expected_state);
            }
            drop(h.to_host);
            assert!(h.task.await.unwrap().is_ok());
        }
    }

    #[tokio::test]
    async fn file_transfer_notices_issue_and_revoke_on_policy_decisions() {
        use rete_module::decision::{ApprovalRequest, Approver, ParamsHash, PeerKeyHash};
        use rete_module::manifest::ModuleId;

        let decisions = Arc::new(Mutex::new((
            allow_unconstrained(),
            allow_unconstrained(),
        )));
        let closure_decisions = decisions.clone();
        let hub = Arc::new(EnforcementHub::new());
        let mut h = with_enforcement(
            admitted(Admission::Known),
            false,
            Arc::new(move |_, module| {
                let guard = closure_decisions.lock().unwrap();
                match module {
                    "files.manager" => guard.0.clone(),
                    "clipboard.files" => guard.1.clone(),
                    _ => allow_unconstrained(),
                }
            }),
            Some(hub.clone()),
            None,
        );
        h.confirm();
        h.settle().await;
        let initial = h.received().await;
        let notices = file_transfer_notices(&initial);
        assert_eq!(notices.len(), 2);
        assert!(
            notices
                .iter()
                .all(|notice| notice.state == 1 && notice.approval_generation == 1),
            "{notices:?}"
        );

        // Deny revokes files.manager upload approval.
        decisions.lock().unwrap().0 = Decision::deny(ReasonCode::PolicyDenied);
        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "files.manager".to_owned(),
            decision: Decision::deny(ReasonCode::PolicyDenied),
            now: unix_now(),
        });
        h.settle().await;
        let messages = h.received().await;
        let notices = file_transfer_notices(&messages);
        assert!(
            notices.iter().any(|notice| notice.extension_id == 1003
                && notice.request_id == FILES_MANAGER_REQUEST_ID
                && notice.state == 2
                && notice.approval_generation == 2),
            "{notices:?}"
        );
        assert!(!notices.iter().any(|notice| notice.extension_id == 11));

        // Verified unconstrained allow re-issues files.manager upload approval.
        decisions.lock().unwrap().0 = allow_unconstrained();
        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "files.manager".to_owned(),
            decision: allow_unconstrained(),
            now: unix_now(),
        });
        h.settle().await;
        let messages = h.received().await;
        let notices = file_transfer_notices(&messages);
        assert!(
            notices.iter().any(|notice| notice.extension_id == 1003
                && notice.request_id == FILES_MANAGER_REQUEST_ID
                && notice.state == 1
                && notice.approval_generation == 3),
            "{notices:?}"
        );

        // Unchanged decision sends no duplicate notice.
        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "files.manager".to_owned(),
            decision: allow_unconstrained(),
            now: unix_now(),
        });
        h.settle().await;
        assert!(file_transfer_notices(&h.received().await).is_empty());

        // DownloadOnly revokes clipboard.files upload approval.
        decisions.lock().unwrap().1 =
            Decision::allow(rete_module::constraints::Constraints::read_only());
        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "clipboard.files".to_owned(),
            decision: Decision::allow(rete_module::constraints::Constraints::read_only()),
            now: unix_now(),
        });
        h.settle().await;
        let messages = h.received().await;
        let notices = file_transfer_notices(&messages);
        assert!(
            notices.iter().any(|notice| notice.extension_id == 11
                && notice.request_id == CLIPBOARD_FILES_REQUEST_ID
                && notice.state == 2
                && notice.approval_generation == 2),
            "{notices:?}"
        );
        assert!(!notices.iter().any(|notice| notice.extension_id == 1003));

        // Pending is not allowed and reports state 0.
        decisions.lock().unwrap().1 = Decision::pending(ApprovalRequest {
            approver: Approver::HostUser,
            module: ModuleId::new("clipboard.files"),
            peer: PeerKeyHash::zero(),
            params_hash: ParamsHash::zero(),
            expires_at: unix_now() + 3600,
        });
        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "clipboard.files".to_owned(),
            decision: Decision::pending(ApprovalRequest {
                approver: Approver::HostUser,
                module: ModuleId::new("clipboard.files"),
                peer: PeerKeyHash::zero(),
                params_hash: ParamsHash::zero(),
                expires_at: unix_now() + 3600,
            }),
            now: unix_now(),
        });
        h.settle().await;
        let messages = h.received().await;
        let notices = file_transfer_notices(&messages);
        assert!(
            notices.iter().any(|notice| notice.extension_id == 11
                && notice.request_id == CLIPBOARD_FILES_REQUEST_ID
                && notice.state == 0
                && notice.approval_generation == 3),
            "{notices:?}"
        );

        // Allow re-issues clipboard.files upload approval.
        decisions.lock().unwrap().1 = allow_unconstrained();
        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "clipboard.files".to_owned(),
            decision: allow_unconstrained(),
            now: unix_now(),
        });
        h.settle().await;
        let messages = h.received().await;
        let notices = file_transfer_notices(&messages);
        assert!(
            notices.iter().any(|notice| notice.extension_id == 11
                && notice.request_id == CLIPBOARD_FILES_REQUEST_ID
                && notice.state == 1
                && notice.approval_generation == 4),
            "{notices:?}"
        );

        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn file_transfer_notice_revokes_on_snapshot_termination() {
        let deadline = unix_now() + 3600;
        let (mut h, hub, records) = clipboard_files_decision(Decision::allow(
            rete_module::constraints::Constraints::time_limited(deadline),
        ));
        h.confirm();
        h.settle().await;
        let initial = h.received().await;
        assert!(file_transfer_notices(&initial)
            .iter()
            .any(|notice| notice.extension_id == 11
                && notice.state == 1
                && notice.approval_generation == 1));
        let (offer, _peer) = test_remote_offer(9).await;
        h.to_host
            .send(Request::ClipboardFiles(offer))
            .await
            .unwrap();
        h.settle().await;

        hub.send(EnforcementSignal::Tick {
            session_id: Some(7),
            now: deadline,
        });
        let messages = h
            .until(|message| matches!(message, HostMsg::ModuleRefusal(_)))
            .await;
        assert!(
            file_transfer_notices(&messages)
                .iter()
                .any(|notice| notice.extension_id == 11
                    && notice.state == 2
                    && notice.approval_generation == 2),
            "{messages:?}"
        );
        assert_eq!(records.lock().unwrap().len(), 1);
        assert!(!h.task.is_finished());
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[test]
    fn file_transfer_request_ids_are_per_module() {
        assert_eq!(FILES_MANAGER_REQUEST_ID[..15], [0x46; 15]);
        assert_eq!(CLIPBOARD_FILES_REQUEST_ID[..15], [0x46; 15]);
        assert_eq!(FILES_MANAGER_REQUEST_ID[15], 0x01);
        assert_eq!(CLIPBOARD_FILES_REQUEST_ID[15], 0x02);
        assert_eq!(
            file_transfer_request_id("files.manager"),
            Some(FILES_MANAGER_REQUEST_ID)
        );
        assert_eq!(
            file_transfer_request_id("clipboard.files"),
            Some(CLIPBOARD_FILES_REQUEST_ID)
        );
        assert_eq!(file_transfer_request_id("media.mic"), None);
    }

    #[test]
    fn file_transfer_notice_send_failure_does_not_suppress_retry() {
        let (out, mut control, _bulk) = queue::channel();
        let filler = HostMsg::ViewOnly {
            on: false,
            locked: false,
        };
        for _ in 0..32 {
            out.send(&filler).unwrap();
        }
        let mut notices = FileTransferNotices::default();
        notices.initialized = true;
        notices.files_manager.send(&out, "files.manager", 1);
        assert_eq!(notices.files_manager.last_state, None);
        assert_eq!(notices.files_manager.approval_generation, 0);
        assert_eq!(notices.files_manager.pending_state, Some(1));

        // Free one queued control message, then retry the failed notice.
        assert!(control.try_recv().is_some());
        notices.retry_pending(&out);
        assert_eq!(notices.files_manager.last_state, Some(1));
        assert_eq!(notices.files_manager.approval_generation, 1);
        assert_eq!(notices.files_manager.pending_state, None);

        let mut queued = Vec::new();
        while let Some(frame) = control.try_recv() {
            if let Ok(message) = framing::decode_known(&frame[framing::PREFIX..]) {
                queued.push(message);
            }
        }
        let notice = queued
            .into_iter()
            .find_map(|message| match message {
                HostMsg::ApprovalNotice(notice) => Some(notice),
                _ => None,
            })
            .expect("retried approval notice was queued");
        assert_eq!(notice.request_id, FILES_MANAGER_REQUEST_ID);
        assert_eq!(notice.extension_id, 1003);
        assert_eq!(notice.approval_generation, 1);
        assert_eq!(notice.state, 1);
    }

    #[tokio::test]
    async fn file_transfer_notices_follow_effective_session_mode_and_view_only() {
        for (mode, files_manager, clipboard_files) in [
            (SessionMode::Desktop, 1u8, 1u8),
            (ext(), 2, 1),
            (SessionMode::Application, 2, 1),
            (SessionMode::ModuleStandalone, 1, 2),
            (SessionMode::Terminal, 2, 2),
            (SessionMode::ViewOnly, 2, 2),
        ] {
            let mut h = with_intro(Admitted {
                mode,
                ..admitted(Admission::Known)
            });
            h.confirm();
            h.settle().await;
            let notices = file_transfer_notices(&h.received().await);
            assert_eq!(notices.len(), 2, "{mode:?}: {notices:?}");
            for notice in notices {
                let expected = match notice.extension_id {
                    1003 => files_manager,
                    11 => clipboard_files,
                    other => panic!("unexpected file transfer extension {other}"),
                };
                assert_eq!(notice.state, expected, "{mode:?}: {notice:?}");
                let expected_id = if notice.extension_id == 1003 {
                    FILES_MANAGER_REQUEST_ID
                } else {
                    CLIPBOARD_FILES_REQUEST_ID
                };
                assert_eq!(notice.request_id, expected_id, "{mode:?}: {notice:?}");
            }
            drop(h.to_host);
            assert!(h.task.await.unwrap().is_ok());
        }

        let mut h = with_intro(admitted(Admission::Known));
        h.confirm();
        h.settle().await;
        let initial = file_transfer_notices(&h.received().await);
        assert_eq!(initial.len(), 2);
        assert!(
            initial
                .iter()
                .all(|notice| notice.state == 1 && notice.approval_generation == 1),
            "{initial:?}"
        );

        // Host policy enters view-only: both forbidden modules revoke.
        h.policy.send_replace(true);
        let messages = h
            .until(|message| {
                matches!(
                    message,
                    HostMsg::ApprovalNotice(notice)
                        if is_file_transfer_request_id(notice.request_id)
                            && notice.state == 2
                )
            })
            .await;
        let notices = file_transfer_notices(&messages);
        assert_eq!(notices.len(), 2, "{notices:?}");
        assert!(
            notices
                .iter()
                .all(|notice| notice.state == 2 && notice.approval_generation == 2),
            "{notices:?}"
        );
        assert!(notices.iter().any(|notice| notice.extension_id == 1003
            && notice.request_id == FILES_MANAGER_REQUEST_ID));
        assert!(notices.iter().any(|notice| notice.extension_id == 11
            && notice.request_id == CLIPBOARD_FILES_REQUEST_ID));

        // Host unlocks, controller leaves view-only: approvals restore.
        h.policy.send_replace(false);
        h.settle().await;
        let _ = h.received().await;
        h.send(ControllerMsg::ViewOnly { on: false }).await;
        let messages = h
            .until(|message| {
                matches!(
                    message,
                    HostMsg::ApprovalNotice(notice)
                        if is_file_transfer_request_id(notice.request_id)
                            && notice.state == 1
                )
            })
            .await;
        let notices = file_transfer_notices(&messages);
        assert_eq!(notices.len(), 2, "{notices:?}");
        assert!(
            notices
                .iter()
                .all(|notice| notice.state == 1 && notice.approval_generation == 3),
            "{notices:?}"
        );

        // Controller-requested view-only transitions also republish.
        h.send(ControllerMsg::ViewOnly { on: true }).await;
        let messages = h
            .until(|message| {
                matches!(
                    message,
                    HostMsg::ApprovalNotice(notice)
                        if is_file_transfer_request_id(notice.request_id)
                            && notice.state == 2
                            && notice.approval_generation == 4
                )
            })
            .await;
        assert_eq!(file_transfer_notices(&messages).len(), 2);

        h.send(ControllerMsg::ViewOnly { on: false }).await;
        let messages = h
            .until(|message| {
                matches!(
                    message,
                    HostMsg::ApprovalNotice(notice)
                        if is_file_transfer_request_id(notice.request_id)
                            && notice.state == 1
                            && notice.approval_generation == 5
                )
            })
            .await;
        assert_eq!(file_transfer_notices(&messages).len(), 2);

        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn file_transfer_notice_keeps_active_read_only_snapshot_over_host_wide_allow() {
        let (mut h, hub, _records) = clipboard_files_decision(Decision::allow(
            rete_module::constraints::Constraints::read_only(),
        ));
        h.confirm();
        h.settle().await;
        let initial = file_transfer_notices(&h.received().await);
        assert!(
            initial.iter().any(|notice| notice.extension_id == 11
                && notice.state == 2
                && notice.approval_generation == 1),
            "{initial:?}"
        );
        let (offer, _peer) = test_remote_offer(21).await;
        h.to_host
            .send(Request::ClipboardFiles(offer))
            .await
            .unwrap();
        h.settle().await;
        let _ = h.received().await;

        hub.send(EnforcementSignal::PolicyDecision {
            session_id: None,
            module: "clipboard.files".to_owned(),
            decision: allow_unconstrained(),
            now: unix_now(),
        });
        h.settle().await;
        let messages = h.received().await;
        let notices = file_transfer_notices(&messages);
        assert!(
            !notices.iter().any(|notice| notice.extension_id == 11),
            "active read_only snapshot must not be overridden by unconstrained allow broadcast: {notices:?}"
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn file_transfer_notice_prefers_session_decision_over_host_wide_broadcast() {
        // Session-scoped deny closure: a host-wide allow must not override it.
        let hub = Arc::new(EnforcementHub::new());
        let mut h = with_enforcement(
            admitted(Admission::Known),
            false,
            Arc::new(|sid: u64, module: &str| {
                if sid == 7 && matches!(module, "files.manager" | "clipboard.files") {
                    Decision::deny(ReasonCode::PolicyDenied)
                } else {
                    allow_unconstrained()
                }
            }),
            Some(hub.clone()),
            None,
        );
        h.confirm();
        h.settle().await;
        let initial = file_transfer_notices(&h.received().await);
        assert_eq!(initial.len(), 2);
        assert!(
            initial.iter().all(|notice| notice.state == 2),
            "{initial:?}"
        );

        hub.send(EnforcementSignal::PolicyDecision {
            session_id: None,
            module: "clipboard.files".to_owned(),
            decision: allow_unconstrained(),
            now: unix_now(),
        });
        h.settle().await;
        let notices = file_transfer_notices(&h.received().await);
        assert!(
            notices.is_empty(),
            "host-wide allow must not override session-scoped deny: {notices:?}"
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());

        // Session-scoped allow closure: a host-wide deny must not override it.
        let decisions: Arc<dyn Fn(u64, &str) -> Decision + Send + Sync> =
            Arc::new(allow_decisions);
        let hub = Arc::new(EnforcementHub::new());
        let mut h = with_enforcement(
            admitted(Admission::Known),
            false,
            decisions,
            Some(hub.clone()),
            None,
        );
        h.confirm();
        h.settle().await;
        let initial = file_transfer_notices(&h.received().await);
        assert_eq!(initial.len(), 2);
        assert!(
            initial.iter().all(|notice| notice.state == 1),
            "{initial:?}"
        );

        hub.send(EnforcementSignal::PolicyDecision {
            session_id: None,
            module: "files.manager".to_owned(),
            decision: Decision::deny(ReasonCode::PolicyDenied),
            now: unix_now(),
        });
        h.settle().await;
        let notices = file_transfer_notices(&h.received().await);
        assert!(
            notices.is_empty(),
            "host-wide deny must not override session-scoped allow: {notices:?}"
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[test]
    fn capture_approval_request_ids_are_fresh_per_grant_and_revoke_cycle() {
        use rete_proto::capability::{CAPTURE_APPROVAL_REQUEST_PREFIX, capture_approval_cycle};

        let (out, mut control, _bulk) = queue::channel();
        let mut approvals = CaptureApprovalNotices::default();
        approvals.sync(&out, Some((1, 10))).unwrap();
        approvals.sync(&out, Some((0, 11))).unwrap();
        approvals.sync(&out, None).unwrap();
        approvals.revoke(&out).unwrap();

        let mut wire = Vec::new();
        while let Some(frame) = control.try_recv() {
            match framing::decode_known(&frame[framing::PREFIX..]).unwrap() {
                HostMsg::ApprovalNotice(notice) => wire.push(notice),
                other => panic!("unexpected message {other:?}"),
            }
        }
        assert_eq!(wire.len(), 4, "{wire:?}");
        assert_eq!(
            wire.iter().map(|notice| notice.state).collect::<Vec<_>>(),
            [1, 2, 1, 2],
            "{wire:?}"
        );
        assert!(
            wire.iter()
                .all(|notice| notice.request_id[..8] == CAPTURE_APPROVAL_REQUEST_PREFIX),
            "{wire:?}"
        );
        assert!(
            wire.iter()
                .all(|notice| notice.extension_id == 0 && notice.approval_generation != 0),
            "{wire:?}"
        );
        let cycles: Vec<u64> = wire
            .iter()
            .map(|notice| capture_approval_cycle(&notice.request_id).expect("capture cycle"))
            .collect();
        assert_eq!(cycles, [1, 2, 3, 4], "{wire:?}");
        assert_eq!(wire[1].terminal_id, wire[0].terminal_id);
        assert_eq!(wire[3].terminal_id, wire[2].terminal_id);
        assert!(
            wire.windows(2)
                .all(|pair| pair[0].request_id != pair[1].request_id)
        );

        // The u16 witness saturates instead of wrapping into an older grant;
        // the monotonic request_id cycle stays the unique identity.
        approvals.generation = u16::MAX;
        approvals.cycle = 100;
        approvals.sync(&out, Some((2, 20))).unwrap();
        let frame = control.try_recv().unwrap();
        let notice = match framing::decode_known(&frame[framing::PREFIX..]).unwrap() {
            HostMsg::ApprovalNotice(notice) => notice,
            other => panic!("unexpected message {other:?}"),
        };
        assert_eq!(notice.approval_generation, u16::MAX);
        assert_eq!(
            capture_approval_cycle(&notice.request_id),
            Some(101),
            "{notice:?}"
        );
    }

    #[tokio::test]
    async fn capture_approval_notice_follows_host_surface_and_revokes() {
        use rete_proto::capability::CaptureApprovalNotice;

        let mut h = session(Admission::Known);
        h.settle().await;
        assert!(
            capture_approval_notices(&h.received().await).is_empty(),
            "no capture approval before the host approves a surface"
        );

        h.set_capture_target(Some((1, 10)));
        h.wake().await;
        let notices = capture_approval_notices(&h.received().await);
        let first = notices.last().copied().expect("host must issue approval");
        assert!(first.approved);
        assert_eq!(first.display, 1);
        assert_ne!(first.grant, 0);
        assert_eq!(
            CaptureApprovalNotice::from_approval_notice(&first.into_approval_notice()),
            Some(first)
        );

        // Polling the same surface does not churn grants.
        h.wake().await;
        assert!(capture_approval_notices(&h.received().await).is_empty());

        // Display switch withdraws the old surface before approving the new one.
        h.set_capture_target(Some((0, 11)));
        h.wake().await;
        let switched = capture_approval_notices(&h.received().await);
        assert_eq!(switched.len(), 2, "{switched:?}");
        assert!(!switched[0].approved);
        assert_eq!(
            (switched[0].display, switched[0].surface),
            (first.display, first.surface)
        );
        assert!(switched[1].approved);
        assert_eq!(switched[1].display, 0);
        assert_ne!(switched[1].surface, first.surface);

        // The same display index with a new surface revision also revokes first.
        h.set_capture_target(Some((0, 12)));
        h.wake().await;
        let changed = capture_approval_notices(&h.received().await);
        assert_eq!(changed.len(), 2, "{changed:?}");
        assert!(!changed[0].approved);
        assert!(changed[1].approved);
        assert_ne!(changed[1].surface, switched[1].surface);

        // Withdrawing approval emits a revocation and nothing else.
        h.set_capture_target(None);
        h.wake().await;
        let revoked = capture_approval_notices(&h.received().await);
        assert_eq!(revoked.len(), 1, "{revoked:?}");
        assert!(!revoked[0].approved);
        assert_eq!(revoked[0].surface, changed[1].surface);

        // Re-approval, then session end withdraws the live approval.
        h.set_capture_target(Some((2, 20)));
        h.wake().await;
        let approved = capture_approval_notices(&h.received().await);
        let last = approved.last().copied().expect("re-approved");
        assert!(last.approved);
        h.set_capture_target(None);
        h.wake().await;
        let reopened = capture_approval_notices(&h.received().await);
        assert_eq!(reopened.len(), 1);
        assert!(!reopened[0].approved);

        h.set_capture_target(Some((2, 21)));
        h.wake().await;
        let active = capture_approval_notices(&h.received().await);
        let active = active.last().copied().expect("active approval");
        drop(h.to_host);
        let result = tokio::time::timeout(Duration::from_secs(2), &mut h.task)
            .await
            .expect("session did not terminate")
            .expect("session task panicked");
        assert!(result.is_ok(), "session ended with error: {result:?}");
        let mut ended = Vec::new();
        for _ in 0..200 {
            ended.extend(std::iter::from_fn(|| h.control.try_recv())
                .map(|b| framing::decode_known(&b[framing::PREFIX..]).unwrap()));
            if ended.iter().any(|m| matches!(m, HostMsg::ApprovalNotice(_))) { break; }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let ended = capture_approval_notices(&ended);
        assert!(
            ended.iter().any(|notice| !notice.approved
                && notice.display == active.display
                && notice.surface == active.surface),
            "session end must withdraw the active capture approval: {ended:?}"
        );
    }

    #[tokio::test]
    async fn policy_locked_view_only_revokes_capture_approval_immediately() {
        let mut h = session(Admission::Known);
        h.settle().await;
        let _ = h.received().await;
        h.set_capture_target(Some((1, 10)));
        h.wake().await;
        let approved = capture_approval_notices(&h.received().await);
        let active = approved.last().copied().expect("host must issue approval");
        assert!(active.approved);

        h.policy.send_replace(true);
        // No extra platform event: the effective view-only change in this loop
        // iteration must revoke the approval before waiting again.
        let messages = h
            .until(|message| matches!(message, HostMsg::ViewOnly { on: true, locked: true }))
            .await;
        let revoked = capture_approval_notices(&messages);
        let revoke = revoked
            .iter()
            .find(|notice| !notice.approved && notice.surface == active.surface)
            .expect("view-only lock must revoke capture approval");
        assert!(revoke.cycle > active.cycle);
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    fn with_peripheral_decision(
        module: &'static str,
        decision: Decision,
    ) -> (Harness, Arc<EnforcementHub>) {
        let hub = Arc::new(EnforcementHub::new());
        let closure = decision;
        let h = with_enforcement(
            admitted(Admission::Known),
            false,
            Arc::new(move |_, name| {
                if name == module {
                    closure.clone()
                } else {
                    allow_unconstrained()
                }
            }),
            Some(hub.clone()),
            None,
        );
        (h, hub)
    }

    fn peripheral_notices_for(
        messages: &[HostMsg],
        extension_id: u16,
    ) -> Vec<rete_proto::session::ApprovalNotice> {
        messages
            .iter()
            .filter_map(|message| match message {
                HostMsg::ApprovalNotice(notice) if notice.extension_id == extension_id => {
                    Some(*notice)
                }
                _ => None,
            })
            .collect()
    }

    fn occupancy_notices(
        messages: &[HostMsg],
        module: &str,
    ) -> Vec<rete_proto::session::ApprovalNotice> {
        let Some(request_id) = crate::peripheral::occupancy_request_id(module) else {
            return Vec::new();
        };
        messages
            .iter()
            .filter_map(|message| match message {
                HostMsg::ApprovalNotice(notice) if notice.request_id == request_id => {
                    Some(*notice)
                }
                _ => None,
            })
            .collect()
    }

    fn peripheral_refusal(messages: &[HostMsg], extension_id: u16, reason: ReasonCode) -> bool {
        messages.iter().any(|message| {
            matches!(
                message,
                HostMsg::ModuleRefusal(ModuleRefusal {
                    extension_id: id,
                    subsession_id: 0,
                    terminal_id: 0,
                    reason: wire,
                }) if *id == extension_id && *wire == reason.as_u8()
            )
        })
    }

    fn gamepad_event() -> InputEvent {
        InputEvent::Gamepad {
            pad: 0,
            buttons: 0x1000,
            left_trigger: 0,
            right_trigger: 0,
            left_x: 0,
            left_y: 0,
            right_x: 0,
            right_y: 0,
        }
    }

    fn gamepad_input() -> ControllerMsg {
        ControllerMsg::Input {
            t: 0,
            events: vec![gamepad_event()],
        }
    }

    #[tokio::test]
    async fn camera_pending_then_allow_reports_approval_occupancy_and_return() {
        use rete_module::decision::{ApprovalRequest, Approver, ParamsHash, PeerKeyHash};
        let deadline = unix_now() + 3600;
        let approval = ApprovalRequest {
            approver: Approver::HostUser,
            module: rete_module::manifest::ModuleId::new("media.camera"),
            peer: PeerKeyHash::zero(),
            params_hash: ParamsHash::zero(),
            expires_at: deadline,
        };
        let (mut h, hub) = with_peripheral_decision("media.camera", Decision::pending(approval));
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        h.send(ControllerMsg::Camera { generation: 7 }).await;
        let messages = h
            .until(|message| {
                matches!(message, HostMsg::ApprovalNotice(notice) if notice.extension_id == 3 && notice.state == 0)
            })
            .await;
        let pending = peripheral_notices_for(&messages, 3)
            .into_iter()
            .find(|notice| notice.state == 0)
            .expect("pending camera sends state 0");
        assert_ne!(pending.request_id, [0; 16]);
        assert_eq!(pending.subsession_id, 0);
        assert_eq!(pending.terminal_id, 0);
        assert_eq!(pending.approval_generation, 1);
        assert!(
            !h.log
                .take()
                .iter()
                .any(|call| matches!(call, Call::Request(Request::Camera(7)))),
            "pending camera must not start on the platform"
        );

        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "media.camera".to_owned(),
            decision: allow_unconstrained(),
            now: unix_now(),
        });
        let messages = h
            .collect_until(|messages| {
                peripheral_notices_for(messages, 3).iter().any(|notice| {
                    notice.request_id == pending.request_id && notice.state == 1
                }) && occupancy_notices(messages, "media.camera")
                    .iter()
                    .any(|notice| notice.state == 1)
            })
            .await;
        let approved = peripheral_notices_for(&messages, 3)
            .into_iter()
            .find(|notice| notice.request_id == pending.request_id && notice.state == 1)
            .expect("approved camera notice");
        assert_eq!(approved.approval_generation, 2);
        assert!(h.log.take().contains(&Call::Request(Request::Camera(7))));
        let occupancy = occupancy_notices(&messages, "media.camera");
        assert!(
            occupancy.iter().any(|notice| notice.state == 1 && notice.approval_generation != 0),
            "streaming camera must report in-use occupancy: {occupancy:?}"
        );

        h.send(ControllerMsg::Camera { generation: 0 }).await;
        let messages = h
            .collect_until(|messages| {
                occupancy_notices(messages, "media.camera")
                    .iter()
                    .any(|notice| notice.state == 0)
            })
            .await;
        assert!(!occupancy_notices(&messages, "media.camera").is_empty());
        assert!(
            peripheral_notices_for(&messages, 3)
                .iter()
                .any(|notice| notice.state == 2),
            "normal camera stop must close the active approval with a terminal notice: {messages:?}"
        );
        assert!(h.log.take().contains(&Call::Request(Request::Camera(0))));
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn camera_busy_refuses_with_module_busy_and_reports_busy_occupancy() {
        let (mut h, _hub) = with_peripheral_decision("media.camera", allow_unconstrained());
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        h.set_camera_occupancy(PeripheralOccupancy::Busy);
        h.send(ControllerMsg::Camera { generation: 5 }).await;
        let messages = h
            .until(|message| {
                matches!(message, HostMsg::ApprovalNotice(notice) if notice.extension_id == 3 && crate::peripheral::is_occupancy_request_id("media.camera", &notice.request_id) && notice.state == 2)
            })
            .await;
        assert!(peripheral_refusal(&messages, 3, ReasonCode::ModuleBusy));
        let occupancy = occupancy_notices(&messages, "media.camera");
        assert!(occupancy.iter().any(|notice| notice.state == 2));
        let notices = peripheral_notices_for(&messages, 3);
        assert!(!notices.iter().any(|notice| notice.state == 1));
        assert!(h.log.take().contains(&Call::Request(Request::Camera(5))));
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn camera_view_only_and_privacy_revoke_and_return() {
        for privacy in [false, true] {
            let (mut h, _hub) = with_peripheral_decision("media.camera", allow_unconstrained());
            h.confirm();
            h.settle().await;
            let _ = h.received().await;
            h.log.take();
            h.send(ControllerMsg::Camera { generation: 4 }).await;
            h.until(|message| {
                matches!(message, HostMsg::ApprovalNotice(notice) if notice.extension_id == 3 && crate::peripheral::is_occupancy_request_id("media.camera", &notice.request_id) && notice.state == 1)
            })
            .await;
            h.log.take();
            let reason = if privacy {
                h.set_privacy_revokes(true);
                h.wake().await;
                ReasonCode::PolicyDenied
            } else {
                h.policy.send_replace(true);
                ReasonCode::SessionModeForbidden
            };
            let messages = h
                .collect_until(|messages| {
                    occupancy_notices(messages, "media.camera")
                        .iter()
                        .any(|notice| notice.state == 0)
                        && peripheral_notices_for(messages, 3)
                            .iter()
                            .any(|notice| notice.state == 2)
                        && peripheral_refusal(messages, 3, reason)
                })
                .await;
            assert!(
                peripheral_notices_for(&messages, 3)
                    .iter()
                    .any(|notice| notice.state == 2),
                "privacy={privacy}: camera approval must revoke: {messages:?}"
            );
            assert!(
                peripheral_refusal(&messages, 3, reason),
                "privacy={privacy}: camera refusal reason: {messages:?}"
            );
            assert!(
                h.log.take().contains(&Call::Request(Request::Camera(0))),
                "privacy={privacy}: camera must be released on the platform"
            );
            drop(h.to_host);
            assert!(h.task.await.unwrap().is_ok());
        }
    }

    #[tokio::test]
    async fn camera_session_end_releases_and_reports_returned_occupancy() {
        let (mut h, _hub) = with_peripheral_decision("media.camera", allow_unconstrained());
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        h.send(ControllerMsg::Camera { generation: 9 }).await;
        h.until(|message| {
            matches!(message, HostMsg::ApprovalNotice(notice) if notice.extension_id == 3 && crate::peripheral::is_occupancy_request_id("media.camera", &notice.request_id) && notice.state == 1)
        })
        .await;
        h.log.take();
        drop(h.to_host);
        let result = tokio::time::timeout(Duration::from_secs(2), &mut h.task)
            .await
            .expect("session did not terminate")
            .expect("session task panicked");
        assert!(result.is_ok(), "session ended with error: {result:?}");
        assert!(h.log.take().contains(&Call::Request(Request::Camera(0))));
        let mut ended = Vec::new();
        for _ in 0..200 {
            ended.extend(
                std::iter::from_fn(|| h.control.try_recv())
                    .map(|b| framing::decode_known(&b[framing::PREFIX..]).unwrap()),
            );
            if occupancy_notices(&ended, "media.camera")
                .iter()
                .any(|notice| notice.state == 0)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(
            occupancy_notices(&ended, "media.camera")
                .iter()
                .any(|notice| notice.state == 0),
            "session end must report returned camera occupancy: {ended:?}"
        );
    }

    #[tokio::test]
    async fn gamepad_pending_allow_forwards_occupancy_and_release_return() {
        use rete_module::decision::{ApprovalRequest, Approver, ParamsHash, PeerKeyHash};
        let deadline = unix_now() + 3600;
        let approval = ApprovalRequest {
            approver: Approver::HostUser,
            module: rete_module::manifest::ModuleId::new("input.gamepad"),
            peer: PeerKeyHash::zero(),
            params_hash: ParamsHash::zero(),
            expires_at: deadline,
        };
        let (mut h, hub) = with_peripheral_decision("input.gamepad", Decision::pending(approval));
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        h.send(gamepad_input()).await;
        let messages = h
            .until(|message| {
                matches!(message, HostMsg::ApprovalNotice(notice) if notice.extension_id == 4 && notice.state == 0)
            })
            .await;
        let pending = peripheral_notices_for(&messages, 4)
            .into_iter()
            .find(|notice| notice.state == 0)
            .expect("pending gamepad sends state 0");
        assert_ne!(pending.request_id, [0; 16]);
        assert!(
            !h.log
                .take()
                .iter()
                .any(|call| matches!(call, Call::Request(Request::Input(_)))),
            "pending gamepad events must not reach the platform"
        );

        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "input.gamepad".to_owned(),
            decision: allow_unconstrained(),
            now: unix_now(),
        });
        let messages = h
            .collect_until(|messages| {
                peripheral_notices_for(messages, 4).iter().any(|notice| {
                    notice.request_id == pending.request_id && notice.state == 1
                }) && occupancy_notices(messages, "input.gamepad")
                    .iter()
                    .any(|notice| notice.state == 1)
            })
            .await;
        assert!(
            peripheral_notices_for(&messages, 4)
                .iter()
                .any(|notice| notice.request_id == pending.request_id && notice.state == 1 && notice.approval_generation == 2)
        );
        assert!(h.log.take().iter().any(|call| {
            matches!(call, Call::Request(Request::Input(events)) if events.iter().any(is_gamepad_event))
        }));
        assert!(occupancy_notices(&messages, "input.gamepad")
            .iter()
            .any(|notice| notice.state == 1));

        h.send(ControllerMsg::Input {
            t: 0,
            events: vec![InputEvent::ReleaseAll],
        })
        .await;
        let messages = h
            .collect_until(|messages| {
                occupancy_notices(messages, "input.gamepad")
                    .iter()
                    .any(|notice| notice.state == 0)
            })
            .await;
        assert!(occupancy_notices(&messages, "input.gamepad")
            .iter()
            .any(|notice| notice.state == 0));
        assert!(
            peripheral_notices_for(&messages, 4)
                .iter()
                .any(|notice| notice.state == 2),
            "gamepad release must close the approval with a terminal notice: {messages:?}"
        );
        assert!(h
            .log
            .take()
            .contains(&Call::Request(Request::Input(vec![InputEvent::ReleaseAll]))));
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn gamepad_deny_refuses_without_forwarding_and_policy_deny_revokes() {
        let denied = with_peripheral_decision(
            "input.gamepad",
            Decision::deny(ReasonCode::PolicyDenied),
        );
        let (mut h, _hub) = denied;
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        h.send(gamepad_input()).await;
        let messages = h
            .until(|message| matches!(message, HostMsg::ModuleRefusal(_)))
            .await;
        assert!(peripheral_refusal(&messages, 4, ReasonCode::PolicyDenied));
        assert!(
            !h.log
                .take()
                .iter()
                .any(|call| matches!(call, Call::Request(Request::Input(_))))
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());

        let (mut h, hub) = with_peripheral_decision("input.gamepad", allow_unconstrained());
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        h.send(gamepad_input()).await;
        h.until(|message| {
            matches!(message, HostMsg::ApprovalNotice(notice) if notice.extension_id == 4 && crate::peripheral::is_occupancy_request_id("input.gamepad", &notice.request_id) && notice.state == 1)
        })
        .await;
        h.log.take();
        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "input.gamepad".to_owned(),
            decision: Decision::deny(ReasonCode::PolicyDenied),
            now: unix_now(),
        });
        let messages = h
            .collect_until(|messages| {
                occupancy_notices(messages, "input.gamepad")
                    .iter()
                    .any(|notice| notice.state == 0)
                    && peripheral_notices_for(messages, 4)
                        .iter()
                        .any(|notice| notice.state == 2)
                    && peripheral_refusal(messages, 4, ReasonCode::PolicyDenied)
            })
            .await;
        assert!(peripheral_notices_for(&messages, 4)
            .iter()
            .any(|notice| notice.state == 2));
        assert!(peripheral_refusal(&messages, 4, ReasonCode::PolicyDenied));
        assert!(h
            .log
            .take()
            .contains(&Call::Request(Request::Input(vec![InputEvent::ReleaseAll]))));
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn gamepad_session_end_releases_and_reports_returned_occupancy() {
        let (mut h, _hub) = with_peripheral_decision("input.gamepad", allow_unconstrained());
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        h.send(gamepad_input()).await;
        h.until(|message| {
            matches!(message, HostMsg::ApprovalNotice(notice) if notice.extension_id == 4 && crate::peripheral::is_occupancy_request_id("input.gamepad", &notice.request_id) && notice.state == 1)
        })
        .await;
        h.log.take();
        drop(h.to_host);
        let result = tokio::time::timeout(Duration::from_secs(2), &mut h.task)
            .await
            .expect("session did not terminate")
            .expect("session task panicked");
        assert!(result.is_ok(), "session ended with error: {result:?}");
        assert!(h
            .log
            .take()
            .contains(&Call::Request(Request::Input(vec![InputEvent::ReleaseAll]))));
        let mut ended = Vec::new();
        for _ in 0..200 {
            ended.extend(
                std::iter::from_fn(|| h.control.try_recv())
                    .map(|b| framing::decode_known(&b[framing::PREFIX..]).unwrap()),
            );
            if occupancy_notices(&ended, "input.gamepad")
                .iter()
                .any(|notice| notice.state == 0)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(
            occupancy_notices(&ended, "input.gamepad")
                .iter()
                .any(|notice| notice.state == 0),
            "session end must report returned gamepad occupancy: {ended:?}"
        );
    }

    #[tokio::test]
    async fn camera_device_failure_returns_occupancy_without_stale_active_state() {
        let (mut h, _hub) = with_peripheral_decision("media.camera", allow_unconstrained());
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        h.send(ControllerMsg::Camera { generation: 8 }).await;
        h.collect_until(|messages| {
            occupancy_notices(messages, "media.camera")
                .iter()
                .any(|notice| notice.state == 1)
        })
        .await;
        h.log.take();
        h.set_camera_occupancy(PeripheralOccupancy::Free);
        h.wake().await;
        let messages = h
            .collect_until(|messages| {
                occupancy_notices(messages, "media.camera")
                    .iter()
                    .any(|notice| notice.state == 0)
            })
            .await;
        assert!(occupancy_notices(&messages, "media.camera")
            .iter()
            .any(|notice| notice.state == 0));
        // Device failure is reported as a return without another platform stop.
        assert!(!h.log.take().contains(&Call::Request(Request::Camera(0))));
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn camera_and_gamepad_pending_approval_expiry_send_expired_notices_and_refusals() {
        use rete_module::decision::{ApprovalRequest, Approver, ParamsHash, PeerKeyHash};
        let deadline = unix_now() + 3600;
        let approval = |module: &str| ApprovalRequest {
            approver: Approver::HostUser,
            module: rete_module::manifest::ModuleId::new(module),
            peer: PeerKeyHash::zero(),
            params_hash: ParamsHash::zero(),
            expires_at: deadline,
        };

        let (mut camera, camera_hub) = with_peripheral_decision(
            "media.camera",
            Decision::pending(approval("media.camera")),
        );
        camera.confirm();
        camera.settle().await;
        let _ = camera.received().await;
        camera.log.take();
        camera.send(ControllerMsg::Camera { generation: 6 }).await;
        let messages = camera
            .until(|message| {
                matches!(message, HostMsg::ApprovalNotice(notice) if notice.extension_id == 3 && notice.state == 0)
            })
            .await;
        let pending = peripheral_notices_for(&messages, 3)
            .into_iter()
            .find(|notice| notice.state == 0)
            .expect("pending camera notice");
        camera_hub.send(EnforcementSignal::ApprovalExpired {
            session_id: Some(7),
            module: "media.camera".to_owned(),
            now: deadline,
        });
        let messages = camera
            .collect_until(|messages| {
                peripheral_notices_for(messages, 3).iter().any(|notice| {
                    notice.request_id == pending.request_id && notice.state == 3
                }) && peripheral_refusal(messages, 3, ReasonCode::ApprovalDenied)
            })
            .await;
        assert!(peripheral_notices_for(&messages, 3).iter().any(|notice| {
            notice.request_id == pending.request_id && notice.state == 3
        }));
        assert!(peripheral_refusal(&messages, 3, ReasonCode::ApprovalDenied));
        assert!(
            !camera
                .log
                .take()
                .iter()
                .any(|call| matches!(call, Call::Request(Request::Camera(6))))
        );
        drop(camera.to_host);
        assert!(camera.task.await.unwrap().is_ok());

        let (mut gamepad, gamepad_hub) = with_peripheral_decision(
            "input.gamepad",
            Decision::pending(approval("input.gamepad")),
        );
        gamepad.confirm();
        gamepad.settle().await;
        let _ = gamepad.received().await;
        gamepad.log.take();
        gamepad.send(gamepad_input()).await;
        let messages = gamepad
            .until(|message| {
                matches!(message, HostMsg::ApprovalNotice(notice) if notice.extension_id == 4 && notice.state == 0)
            })
            .await;
        let pending = peripheral_notices_for(&messages, 4)
            .into_iter()
            .find(|notice| notice.state == 0)
            .expect("pending gamepad notice");
        gamepad_hub.send(EnforcementSignal::ApprovalExpired {
            session_id: Some(7),
            module: "input.gamepad".to_owned(),
            now: deadline,
        });
        let messages = gamepad
            .collect_until(|messages| {
                peripheral_notices_for(messages, 4).iter().any(|notice| {
                    notice.request_id == pending.request_id && notice.state == 3
                }) && peripheral_refusal(messages, 4, ReasonCode::ApprovalDenied)
            })
            .await;
        assert!(peripheral_notices_for(&messages, 4).iter().any(|notice| {
            notice.request_id == pending.request_id && notice.state == 3
        }));
        assert!(peripheral_refusal(&messages, 4, ReasonCode::ApprovalDenied));
        assert!(
            !gamepad
                .log
                .take()
                .iter()
                .any(|call| matches!(call, Call::Request(Request::Input(_))))
        );
        drop(gamepad.to_host);
        assert!(gamepad.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn mic_occupancy_reports_in_use_busy_and_free_across_sessions() {
        let hub = Arc::new(EnforcementHub::new());
        let decisions = Arc::new(allow_decisions);
        let intro = admitted(Admission::Known);
        let mut first = with_enforcement_session(7, intro.clone(), decisions.clone(), Some(hub.clone()));
        let mut second = with_enforcement_session(8, intro, decisions, Some(hub.clone()));
        for h in [&mut first, &mut second] {
            h.confirm();
            h.settle().await;
            let _ = h.received().await;
            h.log.take();
        }
        first.send(ControllerMsg::Mic { enabled: true }).await;
        first
            .collect_until(|messages| {
                occupancy_notices(messages, "media.mic")
                    .iter()
                    .any(|notice| notice.state == 1)
            })
            .await;
        assert!(first
            .log
            .take()
            .contains(&Call::Request(Request::Mic(true))));

        second.send(ControllerMsg::Mic { enabled: true }).await;
        let messages = second
            .collect_until(|messages| {
                occupancy_notices(messages, "media.mic")
                    .iter()
                    .any(|notice| notice.state == 2)
                    && peripheral_refusal(messages, 2, ReasonCode::ModuleBusy)
            })
            .await;
        assert!(peripheral_refusal(&messages, 2, ReasonCode::ModuleBusy));
        assert!(occupancy_notices(&messages, "media.mic")
            .iter()
            .any(|notice| notice.state == 2));
        assert!(
            !second
                .log
                .take()
                .contains(&Call::Request(Request::Mic(true)))
        );

        first.send(ControllerMsg::Mic { enabled: false }).await;
        first
            .collect_until(|messages| {
                occupancy_notices(messages, "media.mic")
                    .iter()
                    .any(|notice| notice.state == 0)
            })
            .await;
        second.wake().await;
        second
            .collect_until(|messages| {
                occupancy_notices(messages, "media.mic")
                    .iter()
                    .any(|notice| notice.state == 0)
            })
            .await;
        drop(first.to_host);
        drop(second.to_host);
        assert!(first.task.await.unwrap().is_ok());
        assert!(second.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn mic_open_failure_refuses_module_busy_without_active_approval_or_self_occupancy() {
        use rete_module::decision::{ApprovalRequest, Approver, ParamsHash, PeerKeyHash};
        let approval = ApprovalRequest {
            approver: Approver::HostUser,
            module: rete_module::manifest::ModuleId::new("media.mic"),
            peer: PeerKeyHash::zero(),
            params_hash: ParamsHash::zero(),
            expires_at: unix_now() + 3600,
        };

        // Direct Allow without a pending request: open failure refuses busy,
        // releases the lease, and never announces approval/InUse.
        let (mut h, hub, _records) = with_mic_decision(allow_unconstrained());
        h.set_mic_open_failure(Some(ReasonCode::ModuleBusy));
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        h.send(ControllerMsg::Mic { enabled: true }).await;
        h.settle().await;
        let messages = h.received().await;
        assert!(mic_refusal(&messages, ReasonCode::ModuleBusy));
        assert!(!h.log.take().contains(&Call::Request(Request::Mic(true))));
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
        assert!(
            !messages.iter().any(|message| matches!(
                message,
                HostMsg::ApprovalNotice(notice)
                    if notice.extension_id == 2 && notice.state == 1
            )),
            "failed direct open must not emit approved: {messages:?}"
        );
        assert!(occupancy_notices(&messages, "media.mic").is_empty());
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());

        // Pending approval promoted after Allow: open failure emits a terminal
        // denial notice (not approved) and module_busy refusal.
        let (mut h, hub, _records) = with_mic_decision(Decision::pending(approval));
        h.set_mic_open_failure(Some(ReasonCode::ModuleBusy));
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        h.send(ControllerMsg::Mic { enabled: true }).await;
        let messages = h
            .until(|message| {
                matches!(
                    message,
                    HostMsg::ApprovalNotice(notice) if notice.extension_id == 2 && notice.state == 0
                )
            })
            .await;
        let pending = peripheral_notices_for(&messages, 2)
            .into_iter()
            .find(|notice| notice.state == 0)
            .expect("pending mic notice");
        hub.send(EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "media.mic".to_owned(),
            decision: allow_unconstrained(),
            now: unix_now(),
        });
        let messages = h
            .collect_until(|messages| {
                peripheral_notices_for(messages, 2).iter().any(|notice| {
                    notice.request_id == pending.request_id && notice.state == 2
                }) && mic_refusal(messages, ReasonCode::ModuleBusy)
            })
            .await;
        assert!(peripheral_notices_for(&messages, 2).iter().any(|notice| {
            notice.request_id == pending.request_id && notice.state == 2
        }));
        assert!(
            !peripheral_notices_for(&messages, 2)
                .iter()
                .any(|notice| notice.state == 1),
            "failed pending open must not emit approved: {messages:?}"
        );
        assert!(mic_refusal(&messages, ReasonCode::ModuleBusy));
        assert!(!h.log.take().contains(&Call::Request(Request::Mic(true))));
        assert_eq!(hub.exclusive_arbiter().holder("media.mic"), None);
        assert!(
            !occupancy_notices(&messages, "media.mic")
                .iter()
                .any(|notice| notice.state == 1),
            "failed open must not report self occupancy: {messages:?}"
        );
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn gamepad_approved_reuses_request_across_input_batches() {
        let (mut h, _hub) = with_peripheral_decision("input.gamepad", allow_unconstrained());
        h.confirm();
        h.settle().await;
        let _ = h.received().await;
        h.log.take();
        h.send(gamepad_input()).await;
        h.collect_until(|messages| {
            occupancy_notices(messages, "input.gamepad")
                .iter()
                .any(|notice| notice.state == 1)
        })
        .await;
        h.log.take();
        h.send(gamepad_input()).await;
        h.settle().await;
        let messages = h.received().await;
        assert!(
            !peripheral_notices_for(&messages, 4)
                .iter()
                .any(|notice| notice.state == 1),
            "later input batches must not allocate/announce a fresh approval: {messages:?}"
        );
        assert!(h.log.take().iter().any(|call| {
            matches!(call, Call::Request(Request::Input(events)) if events.iter().any(is_gamepad_event))
        }));
        drop(h.to_host);
        assert!(h.task.await.unwrap().is_ok());
    }
}
