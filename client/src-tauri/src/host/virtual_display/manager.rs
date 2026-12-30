//! 管理虚拟显示器的线程（Windows）：每一轮看一眼现在的样子，按 [`Plan`] 走一步（见 `super::plan`）。
//!
//! 有会话的时候第一个会话加入时启动，进程退出时（[`super::shutdown`]）恢复原样再结束。改显示设置、启用停用设备
//! 都要几百毫秒到几秒，放在自己的线程上，不挡会话的任务；改完了告诉会话（`Hub::displays`），
//! 会话马上重新列出显示器，不等定时检查。

use std::time::{Duration, Instant};

use rete_proto::session::{
    VirtualDisplaySettings as Settings, VirtualDisplayState as State,
    VirtualDisplayStatus as Status, VirtualLayoutStatus, VirtualMonitor,
};
use tracing::{info, warn};

use super::block::Blocker;
use super::restore_guard::{Purpose, isolation_lost, recovery_pending, revoke_isolation};
use super::plan::{Capture, Plan, Step, Wants};
use super::{
    ExtensionLayout, ExtensionResolution, HUB, Mode, device, displays_changed as bump, fail, gpu,
    saver, topology,
};
use crate::host::{capture, desktop, dpi_aware};

const RECOVERY_PENDING: &str = "local display recovery still pending";
const BUSY: Duration = Duration::from_millis(500);
/// 有会话的时候多久看一次（发现显示器关了电源）
const WATCH: Duration = Duration::from_secs(1);
const IDLE: Duration = Duration::from_secs(30);
/// 启用之后这么久虚拟显示器还没出来，防窥就算失败
const APPEAR: Duration = Duration::from_secs(15);
/// 查不到显示设置时，先这么多次每 [`BUSY`] 再看一次，之后每 5 秒
const LOOK_TRIES: u32 = 10;
/// 连着这么多轮都要"只留虚拟显示器"（改不成，或者改完了又被放回去），防窥就算失败
const MAX_FAILURES: u32 = 4;

pub(super) fn spawn() -> bool {
    if let Err(e) = std::thread::Builder::new()
        .name("rete-virtual-display".into())
        .spawn(run)
    {
        warn!("can't start the virtual display manager: {e}");
        return false;
    }
    true
}

fn run() {
    info!("virtual display manager started");
    let mut plan = Plan::new(device::was_isolated());
    let mut fill = Plan::default();
    let mut blocker: Option<Blocker> = None;
    let mut enabled_at: Option<Instant> = None;
    let mut failures = 0u32;
    let mut look_failures = 0u32;
    let mut mode = Mode::default();
    let mut primary_scale = None;
    let mut mode_set = false;
    // 驱动只在启用时读配置。快速换分辨率重连时，上一块虚拟屏可能还没撤掉。
    let mut configured: Option<device::Profile> = None;
    let mut managed = false;
    let mut layout_wait = None;
    let mut had_local = false;
    loop {
        let now = Instant::now();
        let (
            wants,
            generation,
            authority,
            stopping,
            layout,
            placement_pending,
            screen,
            usable,
            live,
            settings,
            applied,
            manual,
        ) = {
            let mut w = HUB.wants.lock().unwrap();
            if !w.privacy(now)
                && w.controls
                    .layout
                    .as_ref()
                    .is_some_and(|s| s.monitors.is_empty())
            {
                w.controls.layout = None;
                bump();
            }
            let manual = w.controls.layout.clone();
            let wants = Wants {
                privacy: w.privacy(now) && !w.active_saver,
                extend: w.extending(),
                layout: manual
                    .as_ref()
                    .is_some_and(|s| !s.monitors.is_empty() && s.state != State::Failed),
                sessions: w.sessions(now),
                capture: w.capture(now),
            };
            let settings = w.controls.settings(wants.extend);
            let applied = w.controls.result.is_some_and(|(ext, result)| {
                ext == wants.extend
                    && result.settings == settings
                    && result.state != State::Applying
            });
            (
                wants,
                w.restore_generation,
                w.desktop_authority(&w.controls.desktops, now),
                w.stopping,
                w.extension_layout,
                w.placement_pending,
                w.wants_saver(now),
                w.usable,
                // 只剩观看者或普通桌面正等重连时，保留已有布局，不继续建屏。
                if manual.is_some() {
                    !w.controls.desktops.is_empty()
                } else {
                    !w.sessions.is_empty()
                },
                settings,
                applied,
                manual,
            )
        };
        let mut wants = if stopping { Wants::default() } else { wants };
        let requested = manual.as_ref().filter(|_| wants.layout);
        let monitors = requested.map_or(&[][..], |s| s.monitors.as_slice());
        if requested.is_none() || !live {
            layout_wait = None;
        }
        if !wants.privacy || !usable {
            blocker = None;
        }
        if screen && !plan.isolated {
            let result = dpi_aware(saver::run);
            let mut w = HUB.wants.lock().unwrap();
            w.on = false;
            w.screen_only = false;
            if let Err(e) = result
                && w.wants_saver(Instant::now())
            {
                super::failed(&mut w, capture::wire_detail(&e));
            } else {
                super::publish(&w);
            }
            continue;
        }
        let recovering = recovery_pending(&plan, wants.privacy);
        if !usable && !recovering {
            if stopping {
                break;
            }
            wait(IDLE);
            continue;
        }
        if wants.privacy && blocker.is_none() {
            match Blocker::start() {
                Ok(b) => blocker = Some(b),
                Err(e) => {
                    fail(capture::wire_detail(&e));
                    continue;
                }
            }
        }
        if blocker.as_ref().is_some_and(|b| !b.running()) {
            fail("the local input hooks stopped".into());
            continue;
        }
        desktop::follow();
        let state = device::enabled();
        let enabled = state.as_ref().ok().copied();
        if managed && enabled == Some(false) {
            (enabled_at, mode_set, configured) = (None, false, None);
        }
        super::restore_guard::observe_owned(&mut managed, enabled);
        if isolation_lost(&plan, wants.privacy, enabled) {
            let available = device::usable();
            let mut w = HUB.wants.lock().unwrap();
            if w.restore_generation == generation && !w.active_saver {
                revoke_isolation(&mut w, available);
                super::publish(&w);
            }
            // Re-read demand and generation before attempting recovery.
            continue;
        }
        if usable && enabled.is_none() && !device::usable() {
            let mut w = HUB.wants.lock().unwrap();
            w.set_usable(false);
            super::publish(&w);
            continue;
        }
        if !live && enabled == Some(false) {
            wants.sessions = false;
            wants.layout = false;
        }
        let facts = match state.and_then(topology::facts) {
            Ok(f) => {
                look_failures = 0;
                Some(f)
            }
            Err(e) => {
                look_failures += 1;
                if look_failures == 1 || look_failures.is_multiple_of(LOOK_TRIES) {
                    warn!(?enabled, capture = ?wants.capture, "can't look at the displays: {e:#}");
                }
                None
            }
        };
        let pending_step = if recovering && usable && live && !stopping && !screen
            && let Some(f) = &facts
        {
            super::restore_guard::pending_step(&mut fill, wants, f, topology::local_layout(), now)
        } else {
            Step::Restore
        };
        let restoring = recovering && pending_step == Step::Restore;
        if !restoring && wants.capture == Capture::Empty && !still_empty() {
            continue;
        }
        if !restoring
            && let Some(request) = requested
            && live
            && (request.state == State::Applying
                || facts
                    .as_ref()
                    .is_none_or(|f| !f.enabled || !f.virtual_connected))
            && layout_timed_out(&mut layout_wait, now)
        {
            finish_layout(request, State::Failed, vec![]);
            continue;
        }
        let mut step = if recovering {
            pending_step
        } else if let Some(f) = &facts {
            plan.step(wants, f, now)
        } else if let Some(step) = enabled.and_then(|on| plan.without_topology(wants, on, now)) {
            step
        } else {
            if stopping {
                break;
            }
            wait(if look_failures < LOOK_TRIES {
                BUSY
            } else {
                Duration::from_secs(5)
            });
            continue;
        };
        let mut reconfigure = None;
        let physical = facts.as_ref().is_some_and(|f| f.physical_active);
        if physical
            && !plan.isolated
            && !(wants.privacy && enabled == Some(true) && configured.is_some())
            && let Some((m, scale)) = topology::primary_mode()
        {
            mode = m;
            primary_scale = scale;
        }
        // 只有独立扩展屏通过握手指定宽高。普通桌面的选择不会开启防窥或改变本机分辨率。
        let size = layout.map(|l| l.size);
        let target = if let Some(first) = monitors.first() {
            Mode {
                width: first.settings.width,
                height: first.settings.height,
                hz: 60,
            }
        } else if wants.extend && physical {
            size.map_or_else(Mode::default, |s| Mode {
                width: s.width,
                height: s.height,
                hz: 60,
            })
        } else if settings.width != 0 {
            Mode {
                width: settings.width,
                height: settings.height,
                hz: 60,
            }
        } else {
            mode
        };
        let reload = wants.extend
            && size.is_some()
            && physical
            && enabled == Some(true)
            && !plan.isolated
            && configured.as_ref().map(|p| p.mode) != Some(target);
        // 不把手动创建的屏当成临时补屏。撤销布局或变更驱动输出数量时只重建一次；
        // 隔离期间已有的输出只允许原地调整，绝不在这里停用设备。
        let change = layout_change(
            configured.as_ref(),
            monitors,
            plan.isolated || wants.privacy,
        );
        let rebuild = enabled == Some(true)
            && (live || requested.is_none())
            && change == LayoutChange::Restart;
        if rebuild {
            reconfigure = Purpose::for_rebuild(wants);
            step = plan.disable(now);
        }
        if reload && !rebuild {
            // 只对已经独立的扩展屏原地切换，失败时仍可按新尺寸重建设备。
            if step == Step::Idle
                && facts.as_ref().is_some_and(|f| f.extended)
                && let Some(old) = configured.as_mut()
                && old.mode.width == target.height
                && old.mode.height == target.width
                && topology::apply_mode(target).is_ok()
            {
                old.mode = target;
                mode_set = false;
                bump();
                continue;
            }
            step = plan.disable(now);
        }
        if step == Step::Idle
            && live
            && let Some(request) = requested
        {
            let apply = !mode_set || request.state == State::Applying;
            if change == LayoutChange::Defer {
                finish_layout(request, State::Deferred, vec![]);
                mode_set = true;
                layout_wait = None;
            } else {
                if apply && !layout_is_current(&manual) {
                    continue;
                }
                // Windows 有时为新的显示器组合记着“仅虚拟屏”。不能将其当成扩展成功。
                let lost_local = had_local
                    && !plan.isolated
                    && !physical
                    && facts
                        .as_ref()
                        .is_some_and(|f| !f.physical_connected.is_empty());
                let result = if lost_local && apply {
                    Err(anyhow::anyhow!(
                        "local display disappeared while adding virtual displays"
                    ))
                } else {
                    topology::sync_layout(request, apply, plan.isolated, primary_scale)
                };
                match result {
                    Ok(actual) => {
                        layout_wait = None;
                        let state = if actual.iter().any(|d| d.state == State::ScaleFailed) {
                            State::ScaleFailed
                        } else {
                            State::Ready
                        };
                        finish_layout(request, state, actual);
                        mode_set = true;
                    }
                    Err(e) => {
                        if layout_timed_out(&mut layout_wait, now) {
                            warn!("can't configure virtual displays: {e:#}");
                            finish_layout(request, State::Failed, vec![]);
                        } else {
                            // Windows 逐个报告输出；拓扑变化后也可能需要重新拆开镜像。
                            mode_set = false;
                        }
                    }
                }
            }
        }
        if step == Step::Idle
            && live
            && manual.is_none()
            && mode_set
            && applied
            && let Some(actual) = facts.as_ref().and_then(|f| f.virtual_mode)
            && HUB.wants.lock().unwrap().controls.observe(actual)
        {
            bump();
        }
        if step == Step::Idle
            && live
            && manual.is_none()
            && (!mode_set || !applied)
            && let Some(f) = &facts
            && f.virtual_active
            && (!physical || f.extended)
        {
            let changed = topology::apply_mode(target);
            let unregistered = settings.width != 0
                && !configured.as_ref().is_some_and(|base| {
                    device::modes(base.mode, base.primary)
                        .any(|size| size == (target.width, target.height))
                });
            // 驱动只在启用时读模式表。无屏补屏可为新尺寸重建一次；隔离时
            // 绝不能这样做（Windows 会恢复物理屏）。新模式留给下一次启用。
            if changed.is_err()
                && unregistered
                && plan.can_resize_fill(wants, f)
                && topology::current_mode().is_ok()
                && may_rebuild(settings)
            {
                reconfigure = Some(Purpose::Resolution);
                step = plan.disable(now);
            } else {
                let state = if let Err(e) = changed {
                    info!("can't change virtual display resolution: {e:#}");
                    if unregistered && plan.isolated {
                        State::Deferred
                    } else {
                        State::Failed
                    }
                } else {
                    State::Ready
                };
                let result = scale_and_read(settings, primary_scale, state);
                let mut w = HUB.wants.lock().unwrap();
                if w.controls.layout.is_none()
                    && settings == w.controls.settings(wants.extend)
                    && wants.extend == w.extending()
                {
                    w.controls.result = Some((wants.extend, result));
                    mode_set = true;
                    bump();
                }
            }
        }
        if step == Step::Idle
            && wants.extend
            && physical
            && placement_pending
            && let Some(layout) = layout
        {
            match topology::position_extension(layout) {
                Ok(()) => HUB.wants.lock().unwrap().placed(layout),
                Err(e) => warn!("can't position the extended display: {e:#}"),
            }
        }
        let mut busy = true;
        match step {
            Step::Idle => {
                busy = false;
                failures = 0;
            }
            Step::Wait => {
                let since = *enabled_at.get_or_insert(now);
                if wants.privacy && now.duration_since(since) > APPEAR {
                    // 看得出是没出来，还是出来了没认出来（#50）
                    info!("displays: {}", topology::describe());
                    fail("the virtual display didn't show up".into());
                }
            }
            Step::Enable => {
                let gpu = gpu::render_gpu().unwrap_or_else(|e| {
                    warn!(
                        "can't select the virtual display GPU ({e:#}), using the driver's default"
                    );
                    gpu::DEFAULT.to_owned()
                });
                if wants.capture == Capture::Empty && !still_empty() {
                    continue;
                }
                info!(?target, gpu, capture = ?wants.capture, ?facts, "enabling the virtual display");
                let profile = device::Profile {
                    mode: target,
                    primary: Some(mode),
                    layout: monitors.to_vec(),
                };
                if !layout_is_current(&manual) {
                    continue;
                }
                let result =
                    device::write_settings(&profile, &gpu).and_then(|_| device::set_enabled(true));
                if recovering {
                    fill.fill_attempted(Instant::now());
                } else if !wants.privacy && !wants.extend {
                    plan.fill_attempted(Instant::now());
                }
                match result {
                    Ok(()) => {
                        enabled_at = Some(Instant::now());
                        configured = Some(profile);
                        managed = true;
                        had_local = physical;
                        mode_set = false;
                        bump();
                    }
                    Err(e) => {
                        warn!("{e:#}");
                        if let Some(request) = requested {
                            finish_layout(request, State::Failed, vec![]);
                        }
                        if wants.privacy {
                            fail(crate::host::capture::wire_detail(&e));
                        } else if wants.extend {
                            super::fail_extension();
                        }
                    }
                }
            }
            Step::Disable => {
                let mut w = HUB.wants.lock().unwrap();
                if w.restore_generation != generation
                    || (!stopping && (w.extending() != wants.extend
                        || (w.privacy(Instant::now()) && !w.active_saver)
                        || w.controls.layout != manual))
                {
                    continue;
                }
                let purpose = reconfigure.unwrap_or_else(|| {
                    Purpose::planned(&plan, wants, w.extension_departed)
                });
                step = if reconfigure.is_some()
                    && (authority.is_none()
                        || authority != w.desktop_authority(&w.controls.desktops, Instant::now())
                        || w.controls.desktop != settings
                        || (purpose == Purpose::ManualLayout && !w.controls.supports_layout))
                {
                    Step::Idle
                } else {
                    purpose.decide(
                        &plan,
                        wants,
                        &mut managed,
                        || device::enabled().ok(),
                        || topology::facts(true).ok(),
                    )
                };
                if step == Step::Idle {
                    busy = false;
                } else if step == Step::Disable && !topology::cleanup_observable(purpose) {
                    step = Step::Idle;
                    plan.disable_failed(now);
                    busy = false;
                    warn!("virtual display cleanup deferred: live topology is uncertain");
                } else if step == Step::Disable {
                    match device::set_enabled(false) {
                        Ok(()) => {
                            (enabled_at, mode_set, configured, managed) = (None, false, None, false);
                            w.extension_departed = false;
                            w.controls.result = None;
                            bump();
                        }
                        Err(e) => {
                            warn!(?facts, "can't disable the virtual display: {e:#}");
                            plan.disable_failed(Instant::now());
                        }
                    }
                    if wants.extend && !reload && !rebuild {
                        w.fail_extensions();
                        bump();
                    }
                }
            }
            Step::Backoff => {}
            Step::Extend => {
                // Windows 可能记着“复制”或“断开此显示器”，不能只看驱动是否已启用
                match topology::extend(layout.unwrap_or(ExtensionLayout {
                    size: ExtensionResolution {
                        width: target.width,
                        height: target.height,
                    },
                    position: Default::default(),
                })) {
                    Ok(()) => {
                        mode_set = false;
                        bump();
                    }
                    Err(e) => warn!("can't extend the desktop: {e:#}"),
                }
            }
            Step::Isolate => {
                info!("privacy mode: only the virtual display stays on the desktop");
                device::set_isolated(true);
                failures += 1;
                let r = topology::isolate();
                if r.is_ok() {
                    plan.isolated = true;
                    mode_set = false;
                    bump();
                }
                if let Err(e) = &r {
                    warn!("{e:#}");
                }
                let give_up = match &r {
                    Err(_) => failures >= MAX_FAILURES,
                    Ok(()) => failures > MAX_FAILURES,
                };
                if give_up {
                    info!("displays: {}", topology::describe());
                    fail(match r {
                        Err(e) => crate::host::capture::wire_detail(&e),
                        Ok(()) => "Windows keeps putting the local displays back".into(),
                    });
                }
            }
            Step::Attach | Step::Prune => {
                let result = if step == Step::Attach {
                    info!("attaching the virtual display to the empty desktop");
                    topology::attach()
                } else {
                    info!(
                        "the local display was unplugged but is still on the desktop, leaving only the virtual display"
                    );
                    topology::isolate()
                };
                match result {
                    Ok(()) => {
                        mode_set = false;
                        bump();
                    }
                    Err(e) => warn!("{e:#}"),
                }
            }
            Step::Restore => {}
        }
        if step == Step::Restore {
            let current = HUB.wants.lock().unwrap();
            if current.restore_generation != generation
                || (!current.stopping && current.privacy(Instant::now()) && !current.active_saver)
            {
                continue;
            }
            drop(current);
            let result = topology::recover_local(&mut plan, &mut managed);
            if !managed {
                (enabled_at, mode_set, configured) = (None, false, None);
            }
            if !report_recovery(result) {
                if stopping {
                    break;
                }
                wait(super::plan::RETRY);
                continue;
            }
            fill = Plan::default();
            mode_set = false;
            bump();
        }
        {
            let mut w = HUB.wants.lock().unwrap();
            if (enabled == Some(false) || step == Step::Restore)
                && w.controls.result.take().is_some()
            {
                mode_set = false;
                bump();
            }
            let on = wants.privacy && plan.isolated && step == Step::Idle
                && w.privacy(now) && !w.active_saver;
            if w.on != on {
                w.on = on;
                if on {
                    info!("privacy mode is on");
                }
            }
            super::publish(&w);
            if stopping && step == Step::Idle {
                break;
            }
        }
        let period = if busy {
            BUSY
        } else if wants.privacy || wants.sessions || enabled == Some(true) {
            WATCH
        } else {
            IDLE
        };
        wait(period);
    }
    drop(blocker);
    let mut w = HUB.wants.lock().unwrap();
    w.running = false;
    w.on = false;
    w.set_usable(device::usable());
    super::publish(&w);
    HUB.wake.notify_all();
    info!("virtual display manager stopped");
}
fn may_rebuild(settings: Settings) -> bool {
    let w = HUB.wants.lock().unwrap();
    !w.stopping
        && !w.privacy(Instant::now())
        && !w.extending()
        && w.controls.desktops.len() == 1
        && w.controls.layout.is_none()
        && w.controls.desktop == settings
}

#[derive(Debug, PartialEq, Eq)]
enum LayoutChange {
    InPlace,
    Restart,
    Defer,
}

/// 驱动输出和活动路径不同：隔离期间可少用几路，不能为了增屏或增加模式而停用驱动。
fn layout_change(
    profile: Option<&device::Profile>,
    monitors: &[VirtualMonitor],
    protected: bool,
) -> LayoutChange {
    let supports = profile.is_some_and(|p| p.supports(monitors));
    if protected {
        return if monitors.is_empty() || supports {
            LayoutChange::InPlace
        } else {
            LayoutChange::Defer
        };
    }
    let restart = if monitors.is_empty() {
        profile.is_some_and(|p| !p.layout.is_empty())
    } else {
        !supports || profile.is_some_and(|p| p.layout.len().max(1) != monitors.len())
    };
    if restart {
        LayoutChange::Restart
    } else {
        LayoutChange::InPlace
    }
}

fn layout_timed_out(since: &mut Option<Instant>, now: Instant) -> bool {
    now.saturating_duration_since(*since.get_or_insert(now)) >= APPEAR
}

fn layout_is_current(layout: &Option<VirtualLayoutStatus>) -> bool {
    let w = HUB.wants.lock().unwrap();
    !w.stopping && &w.controls.layout == layout && !w.wants_saver(Instant::now())
}

fn finish_layout(request: &VirtualLayoutStatus, state: State, actual: Vec<Status>) {
    if (request.state, &request.actual) == (state, &actual) {
        return;
    }
    let mut w = HUB.wants.lock().unwrap();
    // 不能把耗时的 CCD 操作结果写到刚换过的请求上。
    if let Some(status) = &mut w.controls.layout
        && status == request
    {
        status.state = state;
        status.actual = actual;
        bump();
    }
}

/// 即使 Windows 不支持逐屏 DPI 也不能让防窥失败。实际百分比与请求分开报告，
/// 主屏倍率超过该分辨率允许的最大值时跟随到最近一档，手选超范围则提示。
fn scale_and_read(settings: Settings, primary: Option<u16>, mut state: State) -> Status {
    let scale = match settings.scale {
        0 => primary,
        1 => None,
        percent => Some(percent),
    };
    if let Err(e) = topology::apply_scale(scale, settings.scale == 0) {
        info!("can't change virtual display scale: {e:#}");
        if state == State::Ready {
            state = State::ScaleFailed;
        }
    }
    let (width, height, actual) = topology::current_mode().unwrap_or_default();
    if width == 0 {
        state = State::Failed;
    } else if state == State::Ready && settings.scale > 1 && actual != scale {
        state = State::ScaleFailed;
    }
    Status {
        settings,
        state,
        width,
        height,
        scale: actual.unwrap_or_default(),
    }
}

fn still_empty() -> bool {
    HUB.wants.lock().unwrap().capture(Instant::now()) == Capture::Empty
}

/// 等 `period`，有人叫醒（会话加入、离开，开关防窥，要退出了）就提前回来
pub(super) fn wait(period: Duration) {
    let mut w = HUB.wants.lock().unwrap();
    if w.stopping {
        drop(w);
        std::thread::sleep(Duration::from_millis(200));
        return;
    }
    if !w.poked {
        w = HUB
            .wake
            .wait_timeout_while(w, period, |w| !w.poked && !w.stopping)
            .unwrap()
            .0;
    }
    w.poked = false;
}

pub(super) fn recover() {
    if device::was_isolated() {
        desktop::follow();
        let mut managed = false;
        report_recovery(topology::recover_local(&mut Plan::new(true), &mut managed));
    }
}

fn report_recovery(result: anyhow::Result<()>) -> bool {
    let mut w = HUB.wants.lock().unwrap();
    w.on = false;
    if let Err(e) = result {
        warn!("{RECOVERY_PENDING}: {e:#}");
        w.failed.get_or_insert_with(|| RECOVERY_PENDING.into());
        super::publish(&w);
        return false;
    }
    if w.failed.as_deref() == Some(RECOVERY_PENDING) {
        w.failed = None;
    }
    super::publish(&w);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_restart_for_unsupported_layouts_outside_isolation() {
        use LayoutChange::*;
        let monitor = |width, height| VirtualMonitor {
            settings: Settings {
                width,
                height,
                ..Default::default()
            },
            position: Default::default(),
        };
        let a = monitor(1920, 1080);
        let b = monitor(1220, 2450);
        let profile = device::Profile {
            mode: Mode::default(),
            primary: None,
            layout: vec![a, b],
        };
        let change = |monitors: &[VirtualMonitor], isolated| {
            layout_change(Some(&profile), monitors, isolated)
        };
        assert_eq!(change(&[a, monitor(2450, 1220)], false), InPlace);
        assert_eq!(change(&[a], false), Restart);
        assert_eq!(change(&[a], true), InPlace);
        assert_eq!(change(&[], false), Restart);
        assert_eq!(change(&[], true), InPlace);
        for monitors in [&[a, b, a][..], &[a, monitor(1234, 567)]] {
            assert_eq!(change(monitors, false), Restart);
            assert_eq!(change(monitors, true), Defer);
            assert_eq!(layout_change(None, monitors, true), Defer);
        }
    }
}
