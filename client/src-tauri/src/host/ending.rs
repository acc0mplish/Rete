//! 远程控制结束之后：退出防窥模式、锁屏。
//! See protection-guard.md for the automatic lock and privacy teardown rules.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tracing::info;

use super::virtual_display;

#[path = "ending_guard.rs"]
mod ending_guard;

/// 断线的控制端：等它重连这么久
pub const RECONNECT: Duration = Duration::from_secs(30);
/// 本机的人按了键、点了鼠标（[`local_input`]）之后这么久里断线的控制端不等它重连：控制端的应用被杀掉时，
/// 中转大约 10 秒后（QUIC 的空闲超时）才发现它不在了，这之前按的也算
const PRESENT: Duration = Duration::from_secs(30);

/// 远程控制在不在、断线的在不在等（见模块说明）。纯逻辑，执行在 [`run`]
#[derive(Debug, Default)]
struct State {
    /// 确认了握手、还没结束的会话。值为 true 的是普通远程桌面，只有它们触发自动防窥。
    live: HashMap<u64, bool>,
    /// 有断线的会话在等重连
    waiting: bool,
    /// 等重连的包括普通远程桌面：重连延续这一轮，不重新应用防窥默认值。
    waiting_desktop: bool,
    /// 每次开始等、不再等都加一：过时的等待到期时什么也不做
    epoch: u64,
    /// 被控端要停下来了（[`shutdown`] 之后什么也不做）
    stopping: bool,
    /// 本机的人上一次按键、点鼠标（防窥挡着的时候，见 [`local_input`]）；用过一次就清掉
    local: Option<Instant>,
}

/// 要做什么
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Action {
    Nothing,
    /// 等 [`RECONNECT`]，然后 [`State::expire`] 这一轮
    Wait(u64),
    /// 还有别的会话：只退出防窥（打开它的都走了的话）
    Release,
    /// 远程控制结束了：按设置决定是否锁屏，再退出防窥
    End(u64),
}

impl State {
    /// 返回是否开始了新一轮桌面控制。仅观看、扩展屏、远程应用不占用这次机会。
    fn join(&mut self, session_id: u64, desktop: bool) -> bool {
        if !self.waiting {
            self.epoch += 1;
        }
        let first = desktop && !self.waiting_desktop && !self.live.values().any(|&d| d);
        self.live.insert(session_id, desktop);
        first && !self.stopping
    }

    /// 会话结束了：`clean` 是正常结束（见模块说明）
    fn leave(&mut self, session_id: u64, clean: bool) -> Action {
        self.leave_at(session_id, clean, Instant::now())
    }

    fn leave_at(&mut self, session_id: u64, clean: bool, now: Instant) -> Action {
        let Some(desktop) = self.live.remove(&session_id) else {
            return Action::Nothing;
        };
        if self.stopping || (!desktop && self.waiting) {
            return Action::Nothing;
        }
        if !clean {
            if self.someone_here(now) {
                info!(
                    session_id,
                    "someone at the computer wants to use it, not waiting for the controller"
                );
                return self.stop_waiting(false);
            }
            self.epoch += 1;
            self.waiting = true;
            self.waiting_desktop |= desktop;
            return Action::Wait(self.epoch);
        }
        if !self.live.is_empty() {
            // 断线的还在等：到时候一起
            return if self.waiting {
                Action::Nothing
            } else {
                Action::Release
            };
        }
        // 最后一个正常结束了：不用再等断线的了
        self.stop_waiting((desktop || self.waiting_desktop) && !self.someone_here(now))
    }

    /// 第 `epoch` 轮等待到期了
    fn expire(&mut self, epoch: u64) -> Action {
        if epoch != self.epoch || !self.waiting || self.stopping {
            return Action::Nothing;
        }
        self.stop_waiting(self.waiting_desktop)
    }

    /// 防窥挡住了本机的人按键、点鼠标（见 [`local_input`]）
    fn local_input(&mut self, now: Instant) -> Action {
        self.local = Some(now);
        if self.stopping {
            return Action::Nothing;
        }
        if self.waiting {
            return self.stop_waiting(false);
        }
        if self.live.is_empty() {
            self.epoch += 1;
        }
        Action::Nothing
    }

    /// 本机的人刚按过键、点过鼠标（见 [`PRESENT`]）
    fn someone_here(&self, now: Instant) -> bool {
        self.local
            .is_some_and(|t| now.saturating_duration_since(t) < PRESENT)
    }

    /// 不再等断线的控制端重连：一个会话都不剩了就结束，不然只退出防窥
    fn stop_waiting(&mut self, desktop: bool) -> Action {
        self.epoch += 1;
        self.waiting = false;
        self.waiting_desktop = false;
        if desktop && self.live.is_empty() {
            Action::End(self.epoch)
        } else {
            Action::Release
        }
    }

    /// 被控端要停下来了：返回是否还有远程控制
    fn may_dispatch(&self, epoch: u64, now: Instant) -> bool {
        !self.stopping && self.epoch == epoch && self.live.is_empty() && !self.someone_here(now)
    }

    fn stop(&mut self) -> bool {
        if self.stopping {
            return false;
        }
        self.stopping = true;
        self.epoch += 1;
        self.live.values().any(|&desktop| desktop) || self.waiting_desktop
    }
}

static STATE: LazyLock<Mutex<State>> = LazyLock::new(Mutex::default);

fn state() -> MutexGuard<'static, State> {
    STATE.lock().unwrap()
}

/// 一个会话（确认了握手的）：[`Slot`] 里放着它，会话结束时按结果交回（丢掉了算断线）
struct Presence {
    session_id: u64,
    ended: bool,
}

impl Presence {
    fn end(mut self, clean: bool) {
        self.ended = true;
        leave(self.session_id, clean);
    }
}

impl Drop for Presence {
    fn drop(&mut self) {
        if !self.ended {
            leave(self.session_id, false);
        }
    }
}

/// 会话和启动它的地方共用的一格：会话确认了握手时放进去（[`Slot::confirmed`]），
/// 结束后按结果取出来（[`Slot::end`]）。任务被中止、都丢掉了也算结束（断线）
#[derive(Clone, Default)]
pub struct Slot(Arc<Mutex<Option<Presence>>>);

impl Slot {
    /// 控制端确认了握手。只有新一轮的第一个普通桌面返回 true，重复调用不会再次触发。
    pub fn confirmed(&self, session_id: u64, desktop: bool) -> bool {
        let mut p = self.0.lock().unwrap();
        if let Some(existing) = p.as_ref() {
            // 同一个连接可以在控制和仅观看之间切换，不经过 leave（不能因此锁屏）。
            debug_assert_eq!(existing.session_id, session_id);
            return state().join(session_id, desktop);
        }
        let first = state().join(session_id, desktop);
        *p = Some(Presence {
            session_id,
            ended: false,
        });
        first
    }

    /// 会话结束了：`clean` 是正常结束（控制端断开、本机断开了它），不是的话等它重连（见模块说明）
    pub(super) fn deactivate(&self) {
        if let Some(presence) = self.0.lock().unwrap().as_ref() {
            state().join(presence.session_id, false);
        }
    }

    pub fn end(&self, clean: bool) {
        let p = self.0.lock().unwrap().take();
        if let Some(p) = p {
            p.end(clean);
        }
    }
}

fn leave(session_id: u64, clean: bool) {
    let action = state().leave(session_id, clean);
    run(action);
}

/// 防窥模式挡住了本机的人按键、点鼠标、滚滚轮（Windows 的低级钩子、macOS 的事件监听在自己的线程上调用，
/// 见 `virtual_display`）：本机有人要用电脑。断线了在等重连的控制端不再等：一个会话都不剩了就结束
/// 远程控制；还连着的控制端不管（见模块说明）
pub fn local_input() {
    let action = state().local_input(Instant::now());
    if action != Action::Nothing {
        info!(
            "someone at the computer wants to use it, not waiting for the controller to reconnect"
        );
        // 挡输入的线程要马上回到它的消息循环 / run loop：退出防窥要拿别的锁，放在自己的线程上
        spawn(move || run(action));
    }
}

/// 做 `action`：要等的、要锁屏的（锁屏之后要等锁屏界面出来）放在自己的线程上，不挡会话的任务
fn run(action: Action) {
    match action {
        Action::Nothing => {}
        Action::Release => virtual_display::release_privacy(),
        Action::Wait(epoch) => spawn(move || {
            std::thread::sleep(RECONNECT);
            let action = state().expire(epoch);
            run(action);
        }),
        Action::End(epoch) => spawn(move || {
            lock(|| state().may_dispatch(epoch, Instant::now()));
            virtual_display::release_privacy();
        }),
    }
}

fn spawn(f: impl FnOnce() + Send + 'static) {
    if let Err(e) = std::thread::Builder::new()
        .name("rete-session-end".into())
        .spawn(f)
    {
        tracing::warn!("can't handle the end of the remote control: {e}");
    }
}

/// 结束远程后锁屏：启动时按 config.toml 的 `lock_on_end`，设置里切换的马上生效（[`set_lock_on_end`]）
static LOCK_ON_END: LazyLock<AtomicBool> =
    LazyLock::new(|| AtomicBool::new(crate::config::settings().lock_on_end));

/// 远程控制结束后锁不锁屏
pub fn lock_on_end() -> bool {
    LOCK_ON_END.load(Ordering::Relaxed)
}

/// 改成锁 / 不锁（保存进 config.toml 的是调用的一方，见 `host::set_lock_on_end`）。下一次结束时就按它
pub fn set_lock_on_end(on: bool) {
    LOCK_ON_END.store(on, Ordering::Relaxed);
}

/// 设置允许的话锁屏（见模块说明）
fn lock(eligible: impl FnOnce() -> bool) {
    if !cfg!(test)
        && lock_on_end()
        && {
            let locked = imp::locked();
            eligible() && ending_guard::may_attempt(lock_on_end(), locked)
        }
    {
        lock_now();
    }
}

/// 明确请求锁屏时不依赖“结束远程后锁屏”的偏好。测试不能锁运行测试的电脑。
pub(super) fn lock_now() -> bool {
    if cfg!(test) {
        return false;
    }
    info!("locking the screen");
    imp::lock()
}

/// 被控端要停下来了（在 `virtual_display::shutdown` 之前调用）：还有远程控制的话按设置决定是否锁屏（见模块说明）
pub fn shutdown() {
    if state().stop() {
        info!("stopping with a remote control going on");
        lock(|| !state().someone_here(Instant::now()));
    }
    super::audio::mute::shutdown();
}

#[cfg(windows)]
mod imp {
    use std::time::{Duration, Instant};

    use tracing::info;
    use windows::Win32::System::RemoteDesktop::{
        WTS_CURRENT_SESSION, WTS_SESSIONSTATE_LOCK, WTS_SESSIONSTATE_UNLOCK, WTSActive, WTSFreeMemory,
        WTSINFOEXW, WTSQuerySessionInformationW, WTSSessionInfoEx,
    };
    use windows::Win32::System::Shutdown::LockWorkStation;
    use windows::core::PWSTR;

    pub fn locked() -> Option<bool> {
        let mut buffer = PWSTR::null();
        let mut bytes = 0;
        unsafe {
            WTSQuerySessionInformationW(
                None,
                WTS_CURRENT_SESSION,
                WTSSessionInfoEx,
                &mut buffer,
                &mut bytes,
            )
            .ok()?;
            if buffer.is_null() {
                return None;
            }
            let flags = (bytes as usize >= size_of::<WTSINFOEXW>())
                .then(|| buffer.0.cast::<WTSINFOEXW>().read_unaligned())
                .filter(|info| info.Level == 1)
                .map(|info| info.Data.WTSInfoExLevel1)
                .filter(|session| session.SessionState == WTSActive)
                .map(|session| session.SessionFlags as u32);
            WTSFreeMemory(buffer.0.cast());
            match flags? {
                WTS_SESSIONSTATE_LOCK => Some(true),
                WTS_SESSIONSTATE_UNLOCK => Some(false),
                _ => None,
            }
        }
    }

    /// 锁屏之后最多等锁屏界面这么久（再退出防窥）
    const SHOWN: Duration = Duration::from_secs(2);

    pub fn lock() -> bool {
        // 没人登录（登录界面）、已经锁着时会失败：本来就看不到桌面
        if let Err(e) = unsafe { LockWorkStation() } {
            info!("can't lock the screen: {e}");
            return false;
        }
        // 它只是发起锁屏（异步的）：等输入桌面换成安全桌面
        let deadline = Instant::now() + SHOWN;
        while !super::ending_guard::confirmed(locked()) {
            if Instant::now() >= deadline {
                info!("the lock screen didn't show up in time");
                return false;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        true
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use std::time::{Duration, Instant};

    use tracing::{info, warn};

    pub(super) use crate::host::macos::managed_screen_locked as locked;

    /// 锁屏之后最多等锁上这么久（再退出防窥）
    const SHOWN: Duration = Duration::from_secs(2);
    /// 会话信息里说锁上了之后再等这么久，让锁屏界面画出来（没有量过要多久，宁可多等一会儿：防窥晚一点退出）
    const DRAWN: Duration = Duration::from_millis(500);

    /// 私有框架 login.framework 的 `SACLockScreenImmediate`：和菜单里的"锁定屏幕"一样，不要什么权限。
    /// 它只是发起锁屏：等会话信息里说锁上了（[`macos::screen_locked`]）
    pub fn lock() -> bool {
        if super::ending_guard::confirmed(locked()) {
            return true;
        }
        if !request() {
            return false;
        }
        let deadline = Instant::now() + SHOWN;
        while !super::ending_guard::confirmed(locked()) {
            if Instant::now() >= deadline {
                info!("the lock screen didn't show up in time");
                return false;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        std::thread::sleep(DRAWN);
        true
    }

    /// 发起锁屏，成没成
    fn request() -> bool {
        unsafe {
            let lib = libc::dlopen(
                c"/System/Library/PrivateFrameworks/login.framework/Versions/Current/login"
                    .as_ptr(),
                libc::RTLD_LAZY,
            );
            if lib.is_null() {
                warn!("can't lock the screen: login.framework isn't there");
                return false;
            }
            let f = libc::dlsym(lib, c"SACLockScreenImmediate".as_ptr());
            if f.is_null() {
                warn!("can't lock the screen: SACLockScreenImmediate isn't there");
                return false;
            }
            let f = std::mem::transmute::<*mut libc::c_void, extern "C" fn() -> i32>(f);
            let r = f();
            if r != 0 {
                warn!("can't lock the screen: SACLockScreenImmediate returned {r}");
            }
            r == 0
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod imp {
    use std::process::{Command, Stdio};

    use tracing::warn;

    pub fn locked() -> Option<bool> {
        None
    }

    /// 先请 logind 锁这个会话（桌面环境的锁屏程序响应它），不行（不在 logind 的会话里、没有 loginctl）再试 xdg-screensaver
    pub fn lock() -> bool {
        let ok = |program: &str, args: &[&str]| {
            Command::new(program)
                .args(args)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
        };
        if !ok("loginctl", &["lock-session"]) && !ok("xdg-screensaver", &["lock"]) {
            warn!(
                "can't lock the screen: neither loginctl lock-session nor xdg-screensaver lock worked"
            );
        } else {
            warn!("screen lock was requested but cannot be confirmed on this platform");
        }
        false
    }
}

#[cfg(test)]
#[path = "ending_guard_tests.rs"]
mod tests;
