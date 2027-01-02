//! Rete 客户端：同一个二进制既是被控端也是控制端。
//!
//! * **被控端**一直运行（托盘图标），关掉主窗口也不停；
//! * **主窗口**把两件事放在一起：主页上一边是本机的控制码、配对码和谁在控制本机，一边是输入对方的控制码去控制它，
//!   下面是我的设备；连上之后每台电脑一个标签。设置（外观、本机的选项、服务器、更新）也在主窗口里，托盘菜单只留随手要用的。
//!   用户打开 Rete 时打开主窗口，登录时自动启动的（[`BACKGROUND_ARG`]）只在托盘里；已经在运行时再打开一次，
//!   运行着的那一个打开主窗口（见 [`single_instance`]）。被控端和控制端不互斥，主窗口开着时本机照样能被控制；
//! * Windows 需要安装：为所有用户安装时被控端作为系统服务运行（见 `winsvc`），托盘只负责显示和操作；
//!   仅为当前用户安装时（见 `winsvc::user`）没有系统服务，和调试构建直接运行时一样，被控端在本进程里运行。
//!   macOS / Linux 的被控端一直在本进程里运行；
//! * macOS 的登录时自动启动是系统的登录项（见 [`login_item`]），第一次从"应用程序"文件夹运行时默认打开；
//! * `config.toml`（见 [`config`]）保存服务器设置、本机的控制码、控制台的"我的设备"
//!   （见 [`devices`]）。Windows 在安装目录，macOS 在 `~/Library/Application Support/app.rete.client/`，
//!   Linux 在 `~/.config/rete/`；被删掉了会自动重新生成。主窗口大小、主页背景和防窥图片单独存放，临时文件退出时删除（见 [`ephemeral`]）；
//! * 界面支持中文 / 英文，默认跟随系统语言，选过的记在 `config.toml` 里（见 [`i18n`]）；
//! * macOS 可以在远程控制时暂停 AWDL（隔空投送等用的 Wi-Fi 直连），走 Wi-Fi 时不再周期性地卡顿（见 `awdl`）；
//! * 自动检查更新（GitHub Releases，正式版 / 预发布版两个通道），托盘菜单、控制台里一键更新（见 [`update`]）。

// 最先声明：其它模块都要用到 `tr!`
// The client-root shell support modules (i18n/theme/build_info) live under
// `config/` (owned by `core.identity`) so every desktop profile, including
// the headless agent, owns the files it compiles. `audit.rs` is a host
// adapter and lives under `host/` (`core.host`); controller builds replace the
// host with an inert stub and never compile it.
#[macro_use]
#[path = "config/i18n.rs"]
mod i18n;
pub(crate) use config::env_compat;
#[cfg(all(not(feature = "profile-agent"), any(test, rete_managed_app_lock)))]
mod app_lock;
#[cfg(not(feature = "profile-agent"))]
mod otp_owner_action;
#[cfg(not(feature = "profile-agent"))]
use otp_owner_action::PermissionPane;
#[cfg(not(feature = "profile-controller"))]
#[path = "host/audit.rs"]
mod audit;
#[cfg(target_os = "macos")]
#[cfg_attr(
    all(feature = "profile-controller", not(feature = "profile-agent")),
    path = "module_gate/controller_awdl.rs"
)]
#[cfg_attr(
    feature = "profile-agent",
    path = "host/module_gate/agent_awdl.rs"
)]
mod awdl;
#[path = "config/build_info.rs"]
mod build_info;
#[cfg(not(feature = "profile-agent"))]
mod clipboard;
#[cfg(not(feature = "profile-agent"))]
mod clipfiles;
mod config;
#[cfg(not(feature = "profile-agent"))]
mod session_tools;
/// Credential vault boundary (#115). GH-115 is an existing `core.identity`
/// parent item in the frozen catalog, not a registered module. The synthetic
/// proof compiles only for tests; the explicit local 1Password or Bitwarden
/// desktop integrations compile only with the default-off
/// `vault-one-password` or `vault-bitwarden` feature on macOS non-agent
/// full/controller profiles.
#[cfg(any(
    test,
    all(
        any(feature = "vault-one-password", feature = "vault-bitwarden"),
        target_os = "macos",
        not(feature = "profile-agent"),
        any(feature = "profile-full", feature = "profile-controller")
    )
))]
pub mod credential_vault;
#[cfg(not(feature = "profile-agent"))]
mod console;
#[cfg(not(feature = "profile-agent"))]
mod tailscale;
#[cfg(not(feature = "profile-agent"))]
mod devices;
#[cfg(feature = "profile-agent")]
#[path = "host/module_gate/agent_devices.rs"]
mod devices;
#[cfg(all(
    test,
    not(feature = "profile-controller"),
    not(feature = "profile-agent")
))]
mod e2e;
#[cfg(not(feature = "profile-agent"))]
mod entitlement;
#[cfg(not(feature = "profile-agent"))]
#[cfg_attr(
    feature = "profile-controller",
    path = "module_gate/controller_ephemeral.rs"
)]
mod ephemeral;
#[cfg(not(feature = "profile-agent"))]
mod fullscreen;
#[cfg(feature = "profile-agent")]
#[path = "host/module_gate/agent_entry.rs"]
mod agent_entry;
// Controller builds replace the whole host directory with an inert stub so
// `client/src-tauri/src/host/` never enters controller dep-info.
#[cfg_attr(
    feature = "profile-controller",
    path = "module_gate/controller_host.rs"
)]
pub mod host;

/// Read the current macOS host permissions without requesting access.
pub fn feature_host_permissions() -> Option<(bool, bool)> {
    #[cfg(all(
        target_os = "macos",
        not(any(feature = "profile-controller", feature = "profile-agent"))
    ))]
    {
        let permissions = host::macos::permissions();
        Some((permissions.screen, permissions.input))
    }
    #[cfg(not(all(
        target_os = "macos",
        not(any(feature = "profile-controller", feature = "profile-agent"))
    )))]
    None
}

#[cfg(all(target_os = "macos", not(feature = "profile-agent")))]
mod login_item;
#[cfg(all(target_os = "macos", feature = "profile-agent"))]
#[path = "host/module_gate/agent_login_item.rs"]
mod login_item;
#[cfg(all(any(target_os = "macos", test), not(feature = "profile-agent")))]
mod metal;
#[cfg(not(feature = "profile-agent"))]
mod pointer;
#[cfg(not(feature = "profile-agent"))]
mod popout;
#[cfg(not(feature = "profile-agent"))]
mod single_instance;
#[cfg(not(feature = "profile-agent"))]
pub mod module_gate;
pub mod status;
#[cfg(test)]
mod status_service_tests;
#[cfg_attr(
    all(feature = "profile-controller", not(feature = "profile-agent")),
    path = "module_gate/controller_sysinfo.rs"
)]
#[cfg_attr(
    feature = "profile-agent",
    path = "host/module_gate/agent_sysinfo.rs"
)]
mod sysinfo;
#[path = "config/theme.rs"]
mod theme;
#[cfg(any(test, rete_managed_otp_policy))]
mod totp;
#[cfg(not(feature = "profile-agent"))]
mod tray;
#[cfg(all(
    target_os = "macos",
    not(feature = "profile-controller"),
    not(feature = "profile-agent")
))]
mod uninstall;
#[cfg(not(feature = "profile-agent"))]
mod update;
#[cfg(feature = "profile-agent")]
#[path = "host/module_gate/agent_update.rs"]
mod update;
#[cfg(not(feature = "profile-agent"))]
mod wallpaper;
#[cfg(not(feature = "profile-agent"))]
mod window_size;
#[cfg(not(feature = "profile-agent"))]
mod windows_local_readiness;
#[cfg(all(
    windows,
    not(feature = "profile-controller"),
    not(feature = "profile-agent")
))]
mod winsvc;
#[cfg(all(windows, feature = "profile-controller"))]
#[path = "module_gate/controller_winsvc.rs"]
mod winsvc;
#[cfg(all(windows, feature = "profile-agent"))]
#[path = "host/module_gate/agent_winsvc.rs"]
mod winsvc;
#[cfg(not(feature = "profile-agent"))]
use std::path::PathBuf;
#[cfg(not(feature = "profile-agent"))]
use std::sync::Mutex;
#[cfg(not(feature = "profile-agent"))]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(not(feature = "profile-agent"))]
use std::time::Duration;
#[cfg(not(feature = "profile-agent"))]
use rete_link::Problem;
#[cfg(not(feature = "profile-agent"))]
use rete_link::secure::Identity;
#[cfg(not(feature = "profile-agent"))]
use serde::Serialize;
#[cfg(not(feature = "profile-agent"))]
#[cfg(windows)]
use tauri::Listener;
#[cfg(not(feature = "profile-agent"))]
use tauri::webview::{PermissionKind, PermissionResponse};
#[cfg(not(feature = "profile-agent"))]
use tauri::{AppHandle, Emitter, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};
#[cfg(not(feature = "profile-agent"))]
use tracing::{info, warn};
#[cfg(not(feature = "profile-agent"))]
use host::{HostCmd, HostCode, HostService};
#[cfg(not(feature = "profile-agent"))]
use i18n::Lang;
#[cfg(not(feature = "profile-agent"))]
use status::StatusHub;
#[cfg(not(feature = "profile-agent"))]
const CONSOLE: &str = "main";
#[cfg(not(feature = "profile-agent"))]
/// 登录时自动启动用的命令行参数：只在托盘里运行，不打开主窗口（Windows 的 Run 项带着它，见 `winsvc`）
pub(crate) const BACKGROUND_ARG: &str = "--background";
#[cfg(not(feature = "profile-agent"))]
/// 正在退出（或卸载）：不再弹提示（见 `clipfiles::macos`）
static EXITING: AtomicBool = AtomicBool::new(false);
#[cfg(not(feature = "profile-agent"))]
pub struct AppState {
    hub: StatusHub,
    services: Mutex<Services>,
    console_opening: AtomicBool,
    console_size: std::sync::OnceLock<Mutex<window_size::WindowSize>>,
    webview_dirs: Mutex<Vec<PathBuf>>,
    /// Windows 安装版：被控端在系统服务里运行（托盘只负责显示和操作）
    #[cfg_attr(not(windows), allow(dead_code))]
    service_mode: bool,
    /// 控制台连过来的 WebSocket 地址（第一次要的时候开始监听，见 [`console`]）
    console: tokio::sync::OnceCell<String>,
    /// 自动更新（启动时开始；这个构建没有更新源时没有，见 [`update`]）
    updater: std::sync::OnceLock<update::Updater>,
    /// 主窗口的外观（见 [`theme`]）
    theme: Mutex<theme::Theme>,
    /// 控制台关闭再打开时沿用上次的控制端偏好。
    play_remote_sound: AtomicBool,
}
#[cfg(not(feature = "profile-agent"))]
#[cfg(windows)]
impl AppState {
    /// 为所有用户安装时，配置文件只能由服务写。只有管道重连时会补发的偏好允许离线排队。
    fn send_to_service(&self, msg: winsvc::ipc::ToAgent) -> Result<(), Problem> {
        use winsvc::ipc::ToAgent;
        let connected = self.hub.borrow().service.is_some_and(|s| s.connected);
        let queued = matches!(
            msg,
            ToAgent::SetTheme { .. } | ToAgent::SetPlayRemoteSound { .. }
        );
        match &self.services.lock().unwrap().host {
            Some(Hosting::Service(link)) if connected || queued => {
                link.send(msg);
                Ok(())
            }
            _ => Err(Problem::failed(
                "the Rete service isn't reachable from this session",
            )),
        }
    }
}
#[cfg(not(feature = "profile-agent"))]
#[derive(Default)]
struct Services {
    host: Option<Hosting>,
    /// 控制台开着时：控制台的身份（端到端加密）。控制端服务每个控制台连接一个，在 [`console`] 里
    controller: Option<Identity>,
}
#[cfg(not(feature = "profile-agent"))]
/// 被控端在哪里运行
enum Hosting {
    /// 本进程里
    InProcess(HostService),
    /// Windows 安装版：系统服务里，托盘经命名管道和它通信
    #[cfg(windows)]
    Service(winsvc::ipc::AgentLink),
}
#[cfg(not(feature = "profile-agent"))]
/// 对配对的操作（主窗口）
#[derive(Debug, Clone, Copy)]
enum PairingCmd {
    /// 换一个配对码（暂停了的配对随之恢复）
    NewCode,
    /// 忘掉所有配对过的控制端
    Forget,
}
#[cfg(not(feature = "profile-agent"))]
impl Hosting {
    fn send(&self, cmd: HostCmd) {
        match self {
            Hosting::InProcess(h) => h.send(cmd),
            #[cfg(windows)]
            Hosting::Service(link) => link.send(match cmd {
                HostCmd::KickAll => winsvc::ipc::ToAgent::KickAll,
                HostCmd::NewCode => winsvc::ipc::ToAgent::NewCode,
            }),
        }
    }

    /// 托盘菜单里切换"结束远程后锁屏"（见 `host::ending`）。`hub`：本进程里的被控端用的状态（就是托盘的）
    fn set_lock_on_end(&self, hub: &StatusHub, on: bool) {
        match self {
            Hosting::InProcess(_) => {
                let hub = hub.clone();
                // 要写配置文件，不在主线程上做
                std::thread::spawn(move || host::set_lock_on_end(&hub, on));
            }
            #[cfg(windows)]
            Hosting::Service(link) => link.send(winsvc::ipc::ToAgent::SetLockOnEnd { on }),
        }
    }

    /// 托盘菜单里切换"允许远程终端"（见 `host::terminal`）。`hub`：本进程里的被控端用的状态（就是托盘的）
    #[cfg(not(any(feature = "test-no-terminal", feature = "profile-controller")))]
    fn set_remote_terminal(&self, hub: &StatusHub, on: bool) {
        match self {
            Hosting::InProcess(_) => {
                let hub = hub.clone();
                // 要写配置文件，不在主线程上做
                std::thread::spawn(move || host::terminal::save_allowed(&hub, on));
            }
            #[cfg(windows)]
            Hosting::Service(link) => link.send(winsvc::ipc::ToAgent::SetRemoteTerminal { on }),
        }
    }

    /// 菜单里切换"不自动睡眠"（macOS，见 `host::power`）。`hub`：本进程里的被控端用的状态（就是托盘的）
    fn set_prevent_sleep(&self, hub: &StatusHub, on: bool) {
        match self {
            Hosting::InProcess(_) => {
                let hub = hub.clone();
                // 要写配置文件，不在主线程上做
                std::thread::spawn(move || host::set_prevent_sleep(&hub, on));
            }
            // 服务里的被控端没有这一项（`HostStatus::prevent_sleep` 是 `None`，菜单里不显示）
            #[cfg(windows)]
            Hosting::Service(_) => {}
        }
    }

    fn pairing(&self, cmd: PairingCmd) {
        match self {
            Hosting::InProcess(h) => {
                let gate = h.gate().clone();
                // 要写配置文件，不在主线程上做
                std::thread::spawn(move || match cmd {
                    PairingCmd::NewCode => gate.new_pairing_code(),
                    PairingCmd::Forget => gate.forget_paired(),
                });
            }
            #[cfg(windows)]
            Hosting::Service(link) => link.send(match cmd {
                PairingCmd::NewCode => winsvc::ipc::ToAgent::NewPairingCode,
                PairingCmd::Forget => winsvc::ipc::ToAgent::ForgetPaired,
            }),
        }
    }
}

// ───────────────────────────── 控制台 ─────────────────────────────
#[cfg(not(feature = "profile-agent"))]
/// 控制台按登录用户保存的文件。Windows 为所有用户安装时，config.toml 由服务维护，且所有账户共用。
fn user_file(_app: &AppHandle, name: &str) -> Result<PathBuf, Problem> {
    #[cfg(windows)]
    {
        let dir = _app.path().app_local_data_dir().map_err(Problem::failed)?;
        Ok(dir.join(name))
    }
    #[cfg(not(windows))]
    config::path()
        .map(|p| p.with_file_name(name))
        .ok_or_else(|| Problem::failed("no configuration directory"))
}
#[cfg(not(feature = "profile-agent"))]
/// 启停控制端服务（不涉及窗口）。被控端不受影响：它一直运行（本进程里，或者 Windows 安装版的系统服务里），
/// 控制台开着时本机照样能被控制——以前 macOS / Linux 上打开控制台时被控端停下，忘了关控制台本机就连不上了
fn set_console_service(app: &AppHandle, on: bool) {
    let state = app.state::<AppState>();
    if state.hub.borrow().console == on {
        return;
    }
    info!(console = on, "console service");
    let mut sv = state.services.lock().unwrap();
    // 关掉：控制台连过来的连接和它的会话随之停下（见 console）
    sv.controller = None;
    if on {
        // 控制台的身份（端到端加密）：第一次用时生成，记进 config.toml。
        // 控制端服务在控制台连上来时启动（见 console）
        let (identity, new_key) = config::controller_identity();
        if let Some(key) = new_key {
            save_controller_key(&sv, key);
        }
        sv.controller = Some(identity);
    }
    state.hub.send_modify(|s| s.console = on);
}
#[cfg(not(feature = "profile-agent"))]
/// 记下控制台新生成的身份。Windows 安装版：配置文件由服务里的被控端维护，经命名管道交给它写
#[cfg_attr(not(windows), allow(unused_variables))]
fn save_controller_key(sv: &Services, key: String) {
    #[cfg(windows)]
    if let Some(Hosting::Service(link)) = &sv.host {
        link.send(winsvc::ipc::ToAgent::SaveControllerKey { key });
        return;
    }
    std::thread::spawn(move || {
        if let Err(e) = config::save_controller_key(&key) {
            warn!("can't save the console's identity: {e:#}");
        }
    });
}
#[cfg(not(feature = "profile-agent"))]
/// 打开控制台（已经开着的话带到前台）。关掉控制台就是关掉它的窗口（见 [`on_console_destroyed`]）
pub(crate) fn open_console(app: &AppHandle) {
    set_console_service(app, true);
    show_console_window(app);
}

#[cfg(not(feature = "profile-agent"))]
/// macOS：是否在程序坞里显示图标（也决定能不能用 Command+Tab 切换到控制台）。
/// 只有托盘图标时是"辅助程序"，打开控制台时变成普通程序。
#[cfg(target_os = "macos")]
fn show_in_dock(app: &AppHandle, visible: bool) {
    let policy = if visible {
        tauri::ActivationPolicy::Regular
    } else {
        tauri::ActivationPolicy::Accessory
    };
    let _ = app.set_activation_policy(policy);
}

#[cfg(not(feature = "profile-agent"))]
fn show_console_window(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    show_in_dock(app, true);
    // 托盘双击可能请求打开两次。正在建窗或等首帧时，既不能再建一个，也不能提前显示空窗口。
    let opening = &app.state::<AppState>().console_opening;
    if opening.swap(true, Ordering::AcqRel) {
        return;
    }
    if let Some(w) = app.get_webview_window(CONSOLE) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        opening.store(false, Ordering::Release);
        return;
    }
    let app = app.clone();
    let state = app.state::<AppState>();
    let theme = *state.theme.lock().unwrap();
    let software_cursor = serde_json::json!(config::settings().software_cursor);
    let play_remote_sound = state.play_remote_sound.load(Ordering::Relaxed);
    // Windows 上在主线程同步创建 WebView2 可能死锁，放到异步任务中创建
    tauri::async_runtime::spawn(async move {
        let handle = app.clone();
        let size = window_size::initial(&app);
        let min = window_size::MIN.cast::<f64>();
        let builder =
            WebviewWindowBuilder::new(&app, CONSOLE, WebviewUrl::App("index.html".into()))
                // 控制台用临时数据目录，WebView 记不住授权。用户在连接里主动打开转发后，
                // 只对控制台页面免去 WebView 的重复询问，系统的隐私权限仍然生效。
                .on_permission_request(|view, kind| {
                    if matches!(kind, PermissionKind::Microphone | PermissionKind::Camera)
                        && console::is_console_page(&view)
                    {
                        PermissionResponse::Allow
                    } else {
                        PermissionResponse::Default
                    }
                })
                // 把对方的一个显示器放到单独的窗口里（见 popout）
                .on_new_window(move |url, features| popout::on_new_window(&handle, url, features));
        #[cfg(rete_managed_otp_policy)]
        let builder = builder.on_page_load(otp_owner_action::on_page_load);
        // WebView2 / WebKitGTK 需要一个数据目录（放在临时目录里，用完删除，见 ephemeral）；
        // macOS 的 WKWebView 没有这个概念，隐私模式下不保存网页数据（WebKit 自己在系统临时目录里建的目录见 ephemeral）
        #[cfg(not(target_os = "macos"))]
        let builder = {
            let dir = ephemeral::new_dir();
            app.state::<AppState>()
                .webview_dirs
                .lock()
                .unwrap()
                .push(dir.clone());
            builder.data_directory(dir)
        };
        #[cfg(rete_managed_app_lock)]
        let builder = builder.initialization_script(concat!(
            "window.__RETE_NATIVE_LOCK_MS__ = ",
            env!("RETE_NATIVE_LOCK_MS"),
            ";"
        ));
        #[cfg(rete_managed_otp_policy)]
        let builder = builder.initialization_script(otp_owner_action::INIT_SCRIPT);
        let builder = builder
            .title(console_title())
            // WebView 数据目录是临时的，建窗时注入当前设置，在第一次连接前就能读到。
            .initialization_script(format!(
                "window.__RETE_LANG__ = {:?}; window.__RETE_THEME__ = {:?}; \
                 window.__RETE_SOFTWARE_CURSOR__ = {software_cursor}; \
                 window.__RETE_PLAY_REMOTE_SOUND__ = {play_remote_sound};",
                i18n::current().code(),
                theme.code()
            ))
            .inner_size(size.width, size.height)
            .min_inner_size(min.width, min.height)
            .prevent_overflow()
            .center()
            .incognito(true)
            .disable_drag_drop_handler()
            .theme(theme.native());
        // 网页画出来之前的底色和界面的背景一样。跟随系统、又问不到系统时，窗口建好之后再按窗口的外观定
        let builder = match theme.dark() {
            Some(dark) => builder.background_color(theme::background(dark)),
            // Wry 指定背景色后，WebKit 不再自己填白底。建好窗口后再应用实际系统外观。
            #[cfg(target_os = "macos")]
            None => builder.background_color(theme::background(false)),
            #[cfg(not(target_os = "macos"))]
            None => builder,
        };
        // 无边框：标题栏就是控制台顶部的标签栏（拖动、双击最大化、窗口按钮都由界面处理）。
        // macOS 保留系统的红绿灯按钮，叠在标签栏左侧（与 styles.css 的 40px 标题栏对齐）
        #[cfg(target_os = "macos")]
        let builder = builder
            .initialization_script(metal::decoder_script())
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(16.0, 22.0));
        #[cfg(not(target_os = "macos"))]
        let builder = builder.decorations(false);
        // WebView2 的导航完成、React 挂载都可能早于实际绘制。先监听再建窗，避免漏掉首帧（#326）。
        #[cfg(windows)]
        let (builder, painted, listener) = {
            let (tx, rx) = tokio::sync::oneshot::channel();
            let id = app.once("console-painted", move |_| {
                let _ = tx.send(());
            });
            (builder.visible(false), rx, id)
        };
        let built = builder.build();
        #[cfg(windows)]
        {
            // 页面出错或隐藏时不绘制也不能让窗口一直藏着。
            if built.is_ok() {
                let _ = tokio::time::timeout(Duration::from_secs(2), painted).await;
            }
            app.unlisten(listener);
        }
        match built {
            Ok(w) => {
                if theme.dark().is_none()
                    && let Ok(t) = w.theme()
                {
                    let _ = w.set_background_color(Some(theme::background(t == tauri::Theme::Dark)));
                }
                #[cfg(target_os = "macos")]
                metal::clear_webview_background(&w);
                #[cfg(windows)]
                let _ = w.show();
                let _ = w.set_focus();
            }
            Err(e) => warn!("can't open the console: {e}"),
        }
        app.state::<AppState>()
            .console_opening
            .store(false, Ordering::Release);
    });
}

#[cfg(not(feature = "profile-agent"))]
fn console_title() -> String {
    build_info::PRODUCT_NAME.into()
}

#[cfg(not(feature = "profile-agent"))]
/// 主窗口里换了外观：托盘立即记住，窗口本身跟着换（macOS 的标题栏、窗口的底色）。
fn apply_theme(app: &AppHandle, theme: theme::Theme) {
    let state = app.state::<AppState>();
    *state.theme.lock().unwrap() = theme;
    if let Some(w) = app.get_webview_window(CONSOLE) {
        let _ = w.set_theme(theme.native());
        let dark = theme
            .dark()
            .or_else(|| w.theme().ok().map(|t| t == tauri::Theme::Dark));
        if let Some(dark) = dark {
            let _ = w.set_background_color(Some(theme::background(dark)));
            #[cfg(target_os = "macos")]
            metal::clear_webview_background(&w);
        }
    }
}

#[cfg(not(feature = "profile-agent"))]
/// 把更新的设置记进 config.toml。Windows 安装版：配置文件由服务里的被控端维护，经命名管道交给它写
fn save_update_prefs(state: &AppState) {
    let (channel, check, proxy) = {
        let st = state.hub.borrow();
        (
            st.update.channel,
            st.update.auto_check,
            st.update.proxy.clone(),
        )
    };
    #[cfg(windows)]
    if state.service_mode {
        if let Some(Hosting::Service(link)) = &state.services.lock().unwrap().host {
            link.send(winsvc::ipc::ToAgent::SetUpdate {
                channel,
                check,
                proxy,
            });
        }
        return;
    }
    std::thread::spawn(move || {
        if let Err(e) = config::save_update(channel, check, proxy.as_deref()) {
            warn!("can't save the update settings: {e:#}");
        }
    });
}

#[cfg(not(feature = "profile-agent"))]
fn on_console_destroyed(app: &AppHandle) {
    #[cfg(rete_managed_otp_policy)]
    crate::totp::owner::revoke();
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || window_size::save(&handle));
    // 关掉控制台：控制端服务和它的会话停下。被控端照常运行
    set_console_service(app, false);
    // 弹出窗口里的画面是控制台画的，控制台没了它们也就没用了
    popout::close_all(app);
    #[cfg(target_os = "macos")]
    {
        // 全屏中被关掉时菜单栏和程序坞还藏着
        fullscreen::reset(app);
        show_in_dock(app, false);
    }
    let dirs: Vec<PathBuf> =
        std::mem::take(&mut *app.state::<AppState>().webview_dirs.lock().unwrap());
    for d in dirs {
        ephemeral::remove_in_background(d);
    }
}

// ───────────────────────────── 操作 ─────────────────────────────
#[cfg(not(feature = "profile-agent"))]
/// 主窗口里对本机（被控端）和 Rete 本身的操作（`app_action` 命令）。托盘菜单里的几项也走这里。
/// 和界面之间的 JSON 是 `{ "cmd": "setLockOnEnd", "on": true }` 这样（见 `client/src/lib/api.ts` 的 `HostAction`）；
/// 只有某个系统才有的操作在别的系统上什么也不做
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(tag = "cmd", rename_all = "camelCase")]
enum Action {
    #[cfg(rete_managed_otp_policy)]
    #[serde(rename = "prepareOtpAccess")]
    PrepareOtpAccess {
        #[serde(rename = "requestId")]
        request_id: crate::totp::owner::RequestId,
    },
    #[cfg(rete_managed_otp_policy)]
    #[serde(rename = "dropOtpAccess")]
    DropOtpAccess,
    #[cfg(rete_managed_otp_policy)]
    #[serde(rename = "openOtpPanel")]
    OpenOtpPanel { register: bool, korean: bool },
    /// 断开所有正在控制本机的控制端
    KickAll,
    /// 更换控制码（旧码立即失效，配对也全部作废）
    NewCode,
    /// 换一个配对码（暂停了的配对随之恢复）
    NewPairing,
    /// 忘掉所有配对过的控制端
    ForgetPaired,
    SetLockOnEnd {
        on: bool,
    },
    SetViewOnly {
        on: bool,
    },
    #[cfg(not(any(feature = "test-no-terminal", feature = "profile-controller")))]
    SetRemoteTerminal {
        on: bool,
    },
    #[cfg(target_os = "linux")]
    SetWaylandMode {
        mode: crate::config::wayland::Mode,
    },
    #[cfg(not(any(feature = "test-no-terminal", feature = "profile-controller")))]
    EndTerminal {
        number: u32,
    },
    #[cfg(windows)]
    SetUsbKeyboardMouse {
        on: bool,
    },
    #[cfg(windows)]
    SetVirtualDisplayGpu {
        gpu: String,
    },
    #[cfg(any(windows, target_os = "macos"))]
    SetPrivacySettings {
        change: crate::host::virtual_display::settings::Change,
    },
    /// macOS：不自动睡眠
    SetPreventSleep {
        on: bool,
    },
    /// 开机 / 登录时自动启动（Windows、macOS）
    SetAutostart {
        on: bool,
    },
    /// macOS：打开“设置 → 本机”或从系统设置切回来时，重新读取登录项
    #[cfg(target_os = "macos")]
    RefreshAutostart,
    /// Windows 安装版：启动被控端服务
    StartService,
    /// macOS：远程控制时暂停隔空投送
    SetPauseAwdl {
        on: bool,
    },
    /// macOS：重新安装暂停隔空投送的组件
    RepairAwdl,
    /// macOS：打开系统设置里对应的隐私页面
    OpenPermission {
        pane: PermissionPane,
    },
    /// macOS：卸载 Rete（先确认）
    #[cfg(not(feature = "profile-controller"))]
    Uninstall,
    /// 退出 Rete：被控端也停下，本机不能再被控制
    Quit,
}

#[cfg(not(feature = "profile-agent"))]
#[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
fn do_action(app: &AppHandle, action: Action) {
    #[cfg(rete_managed_otp_policy)]
    if let Action::PrepareOtpAccess { .. } | Action::DropOtpAccess | Action::OpenOtpPanel { .. } =
        action
    {
        return;
    }
    info!(?action, "app action");
    let state = app.state::<AppState>();
    match action {
        Action::KickAll | Action::NewCode => {
            let cmd = match action {
                Action::KickAll => HostCmd::KickAll,
                _ => HostCmd::NewCode,
            };
            if let Some(h) = &state.services.lock().unwrap().host {
                h.send(cmd);
            }
        }
        Action::NewPairing | Action::ForgetPaired => {
            let cmd = match action {
                Action::NewPairing => PairingCmd::NewCode,
                _ => PairingCmd::Forget,
            };
            if let Some(h) = &state.services.lock().unwrap().host {
                h.pairing(cmd);
            }
        }
        // 被控端改好了（写进配置文件）之后状态跟着变，主窗口的开关随之更新
        Action::SetLockOnEnd { on } => {
            if let Some(h) = &state.services.lock().unwrap().host {
                h.set_lock_on_end(&state.hub, on);
            }
        }
        Action::SetViewOnly { on } => {
            if let Some(h) = &state.services.lock().unwrap().host {
                match h {
                    Hosting::InProcess(host) => {
                        let gate = host.gate().clone();
                        std::thread::spawn(move || gate.set_view_only(on));
                    }
                    #[cfg(windows)]
                    Hosting::Service(link) => link.send(winsvc::ipc::ToAgent::SetViewOnly { on }),
                }
            }
        }
        #[cfg(not(any(feature = "test-no-terminal", feature = "profile-controller")))]
        Action::SetRemoteTerminal { on } => {
            if let Some(h) = &state.services.lock().unwrap().host {
                h.set_remote_terminal(&state.hub, on);
            }
        }
        #[cfg(target_os = "linux")]
        Action::SetWaylandMode { mode } => {
            if state.services.lock().unwrap().host.is_some() && host::wayland::active() {
                let hub = state.hub.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    if config::wayland::set(mode).is_ok() {
                        hub.send_modify(|_| {});
                    } else {
                        warn!("can't save the Wayland sharing mode");
                    }
                });
            }
        }
        #[cfg(not(any(feature = "test-no-terminal", feature = "profile-controller")))]
        Action::EndTerminal { number } => match &state.services.lock().unwrap().host {
            Some(Hosting::InProcess(_)) => host::terminal::host().terminate(number),
            #[cfg(windows)]
            Some(Hosting::Service(link)) => link.send(winsvc::ipc::ToAgent::EndTerminal { number }),
            None => {}
        },
        #[cfg(windows)]
        Action::SetUsbKeyboardMouse { on } => match &state.services.lock().unwrap().host {
            Some(Hosting::Service(link)) => {
                link.send(winsvc::ipc::ToAgent::SetUsbKeyboardMouse { on });
            }
            Some(Hosting::InProcess(_)) => {
                let hub = state.hub.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    host::set_usb_keyboard_mouse(&hub, on)
                });
            }
            None => {}
        },
        #[cfg(windows)]
        Action::SetVirtualDisplayGpu { gpu } => match &state.services.lock().unwrap().host {
            Some(Hosting::Service(link)) => {
                link.send(winsvc::ipc::ToAgent::SetVirtualDisplayGpu { gpu });
            }
            Some(Hosting::InProcess(_)) => {
                let hub = state.hub.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    host::virtual_display::gpu::set(&hub, gpu)
                });
            }
            None => {}
        },
        #[cfg(any(windows, target_os = "macos"))]
        Action::SetPrivacySettings { change } => match &state.services.lock().unwrap().host {
            #[cfg(windows)]
            Some(Hosting::Service(link)) => {
                link.send(winsvc::ipc::ToAgent::SetPrivacySettings { change });
            }
            Some(Hosting::InProcess(_)) => {
                let hub = state.hub.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    host::virtual_display::settings::set(&hub, change)
                });
            }
            None => {}
        },
        Action::SetPreventSleep { on } => {
            if let Some(h) = &state.services.lock().unwrap().host {
                h.set_prevent_sleep(&state.hub, on);
            }
        }
        Action::SetAutostart { on } => set_autostart(app, on),
        #[cfg(target_os = "macos")]
        Action::RefreshAutostart => refresh_login_item(state.hub.clone()),
        Action::StartService => {
            #[cfg(windows)]
            std::thread::spawn(|| {
                if let Err(e) = winsvc::start() {
                    warn!("can't start the Rete service: {e:#}");
                }
            });
        }
        Action::SetPauseAwdl { on } => {
            #[cfg(target_os = "macos")]
            if awdl::enabled() != on {
                awdl::toggle(app);
            }
        }
        Action::RepairAwdl => {
            #[cfg(target_os = "macos")]
            awdl::repair(app);
        }
        Action::OpenPermission { pane } => {
            #[cfg(target_os = "macos")]
            host::macos::open_privacy_settings(match pane {
                PermissionPane::Screen => host::macos::PrivacyPane::ScreenRecording,
                PermissionPane::Input => host::macos::PrivacyPane::Accessibility,
                #[cfg(all(feature = "profile-full", not(feature = "profile-controller")))]
                // Review panes require the IPC window and host checks in app_action.
                PermissionPane::ReviewScreen | PermissionPane::ReviewInput => return,
            });
        }
        #[cfg(not(feature = "profile-controller"))]
        Action::Uninstall => {
            // 对话框是模态的：等菜单事件或窗口命令处理完，再在主线程上弹出来
            #[cfg(target_os = "macos")]
            if status::can_uninstall() {
                let handle = app.clone();
                dispatch2::DispatchQueue::main().exec_async(move || uninstall_app(&handle));
            }
        }
        Action::Quit => quit(app),
        #[cfg(rete_managed_otp_policy)]
        Action::PrepareOtpAccess { .. } | Action::DropOtpAccess | Action::OpenOtpPanel { .. } => {}
    }
}

#[cfg(not(feature = "profile-agent"))]
/// 开机 / 登录时自动启动
#[cfg_attr(target_os = "linux", allow(unused_variables))]
fn set_autostart(app: &AppHandle, on: bool) {
    #[cfg(windows)]
    {
        let state = app.state::<AppState>();
        let user = state.hub.borrow().user_autostart.is_some();
        if user {
            // 仅为当前用户安装：登录时自动启动是本用户的启动项，托盘自己改（先写配置文件：它为准）
            let hub = state.hub.clone();
            std::thread::spawn(move || {
                match config::save_autostart(on).and_then(|()| winsvc::user::choose_autostart(on)) {
                    Ok(()) => {
                        info!(on, "autostart changed");
                        hub.send_modify(|s| s.user_autostart = Some(on));
                    }
                    Err(e) => warn!("can't change autostart: {e:#}"),
                }
            });
        } else if let Some(Hosting::Service(link)) = &state.services.lock().unwrap().host {
            link.send(winsvc::ipc::ToAgent::SetAutostart { on });
        }
    }
    #[cfg(target_os = "macos")]
    {
        let hub = app.state::<AppState>().hub.clone();
        login_item::run_async(move || match login_item::set(on, true) {
            Ok(s) => {
                info!(state = ?s, "open at login changed");
                record_login_item(s);
                hub.send_modify(|st| st.login_item = Some(s));
            }
            Err(e) => {
                warn!("{e}");
                hub.send_modify(|_| {});
            }
        });
    }
}

#[cfg(not(feature = "profile-agent"))]
/// 退出 Rete。Windows 安装版：被控端也停止（和直接运行时一样，退出后本机不能再被控制）
fn quit(app: &AppHandle) {
    let state = app.state::<AppState>();
    #[cfg(windows)]
    if state.service_mode {
        let app = app.clone();
        winsvc::quit(move || app.exit(0));
        return;
    }
    let mut sv = state.services.lock().unwrap();
    sv.host = None;
    sv.controller = None;
    drop(sv);
    app.exit(0);
}

#[cfg(not(feature = "profile-agent"))]
/// 托盘菜单（见 [`tray`]）
pub(crate) fn on_menu(app: &AppHandle, id: &str) {
    match id {
        // 也要启动控制端服务，不能只创建窗口
        "open" | "attention" => open_console(app),
        "copy_code" => {
            if let Some(code) = app.state::<AppState>().hub.borrow().host.code {
                match clipboard::set_text(&format!("{code:06}")) {
                    Ok(()) => info!("control code copied"),
                    Err(e) => warn!("copying failed: {e}"),
                }
            }
        }
        "kick_all" => do_action(app, Action::KickAll),
        "update_install" => {
            if let Some(u) = app.state::<AppState>().updater.get() {
                u.install();
            }
        }
        #[cfg(target_os = "macos")]
        "repair_awdl" => do_action(app, Action::RepairAwdl),
        #[cfg(target_os = "macos")]
        "receive_files" => {
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || clipfiles::macos::choose(&handle));
        }
        #[cfg(target_os = "macos")]
        "cancel_receive" => clipfiles::macos::cancel(),
        #[cfg(target_os = "macos")]
        #[cfg(not(feature = "profile-controller"))]
        "uninstall" => do_action(app, Action::Uninstall),
        "quit" => quit(app),
        _ => {
            let state = app.state::<AppState>();
            // 执行前放开状态的读锁：安装隔空投送组件时会立即更新状态。
            let action = tray::toggle_action(&state.hub.borrow(), id);
            if let Some(action) = action {
                do_action(app, action);
                // 系统会自动翻转勾选。先按实际状态刷新，取消安装或保存失败也不会留下错误的勾。
                state.hub.send_modify(|_| {});
            }
        }
    }
}

// ───────────────────────────── 前端命令 ─────────────────────────────

#[cfg(not(feature = "profile-agent"))]
/// 控制台的 `appInfo`（经 WebSocket，见 [`console`]）
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    version: String,
    product_name: String,
    manufacturer: &'static str,
    mit_copyright: &'static str,
    mit_license_notice: &'static str,
    bundle_id: String,
    application_id: String,
    data_path: String,
    service_identifier: String,
    virtual_device_identifier: String,
    brand_id: Option<String>,
    default_server: Option<String>,
    /// Optional branded palette from the shipping entitlement config; applied
    /// only while the product token verdict is valid (base builds).
    brand_theme: Option<entitlement::BrandThemeStatus>,
    /// Offline ui.branding entitlement state and default-theme fallback reason.
    entitlement: entitlement::EntitlementStatus,
    server: String,
    pinned: bool,
    hostname: String,
    lang: Lang,
    /// 配置文件（也保存着我的设备）的路径，控制台的菜单里显示
    config_path: Option<String>,
}

#[cfg(not(feature = "profile-agent"))]
fn base_app_info(
    version: &str,
    server: String,
    pinned: bool,
    hostname: String,
    lang: Lang,
    config_path: Option<String>,
    entitlement: entitlement::EntitlementStatus,
    brand_theme: Option<entitlement::BrandThemeStatus>,
) -> AppInfo {
    app_info_with(
        build_info::app_info(version),
        server,
        pinned,
        hostname,
        lang,
        config_path,
        entitlement,
        brand_theme,
    )
}

#[cfg(not(feature = "profile-agent"))]
fn app_info_with(
    base: rete_module::entitlement::AppInfo,
    server: String,
    pinned: bool,
    hostname: String,
    lang: Lang,
    config_path: Option<String>,
    entitlement: entitlement::EntitlementStatus,
    brand_theme: Option<entitlement::BrandThemeStatus>,
) -> AppInfo {
    AppInfo {
        version: base.version,
        product_name: base.product_name,
        manufacturer: base.manufacturer,
        mit_copyright: base.mit_copyright,
        mit_license_notice: base.mit_license_notice,
        bundle_id: base.bundle_id,
        application_id: base.application_id,
        data_path: base.data_path,
        service_identifier: base.service_identifier,
        virtual_device_identifier: base.virtual_device_identifier,
        brand_id: base.brand_id,
        default_server: base.default_server,
        brand_theme,
        entitlement,
        server,
        pinned,
        hostname,
        lang,
        config_path,
    }
}

#[cfg(not(feature = "profile-agent"))]
fn app_info() -> AppInfo {
    let snapshot = entitlement::current_snapshot();
    base_app_info(
        config::VERSION,
        config::link().server.clone(),
        config::pinned(),
        sysinfo::host_identity().0,
        i18n::current(),
        config::path().map(|p| p.display().to_string()),
        snapshot.status,
        snapshot.brand_theme,
    )
}

#[cfg(not(feature = "profile-agent"))]
/// 我的设备（配置文件里本账户的）
#[tauri::command]
async fn devices_load() -> Vec<devices::Device> {
    tauri::async_runtime::spawn_blocking(devices::load)
        .await
        .unwrap_or_default()
}

#[cfg(not(feature = "profile-agent"))]
/// 保存我的设备（控制台传来整个列表）
#[tauri::command]
#[cfg_attr(not(windows), allow(unused_variables))]
async fn devices_save(
    state: tauri::State<'_, AppState>,
    devices: Vec<devices::Device>,
) -> Result<(), Problem> {
    let list = tauri::async_runtime::spawn_blocking(move || devices::for_file(devices))
        .await
        .map_err(Problem::failed)?
        .map_err(|e| Problem::failed(format!("{e:#}")))?;
    // Windows 安装版：配置文件在安装目录里，由服务里的被控端维护（托盘没有写权限），经命名管道交给它写
    #[cfg(windows)]
    if state.service_mode {
        return state.send_to_service(winsvc::ipc::ToAgent::SaveDevices { devices: list });
    }
    tauri::async_runtime::spawn_blocking(move || config::save_devices(&list))
        .await
        .map_err(Problem::failed)?
        .map_err(|e| Problem::failed(format!("{e:#}")))
}

#[cfg(not(feature = "profile-agent"))]
/// 中转服务器的设置（控制台的服务器详情里显示、修改）
#[tauri::command]
async fn server_config() -> Result<config::ServerConfig, Problem> {
    // 要读配置文件里记住的证书
    tauri::async_runtime::spawn_blocking(config::server_config)
        .await
        .map_err(Problem::failed)
}

#[cfg(not(feature = "profile-agent"))]
/// 控制台里改了中转服务器的设置：写进 config.toml，本机的被控端和控制台马上用新的设置重新连接（见 [`config::set_server`]）。
/// 返回换好之后的设置。地址、指纹不对时返回错误（控制台先按同样的规则检查过，一般到不了这里）
#[tauri::command]
#[cfg_attr(not(windows), allow(unused_variables))]
async fn set_server_config(
    state: tauri::State<'_, AppState>,
    server: String,
    fingerprint: String,
) -> Result<config::ServerConfig, Problem> {
    let choice = config::ServerChoice::new(&server, &fingerprint)
        .map_err(|e| Problem::failed(format!("{e:#}")))?;
    if config::relays::contains(&config::relays::current(), &choice.server) {
        return Err(Problem::failed("duplicate relay server"));
    }
    // Windows 安装版：配置文件由服务里的被控端维护（托盘没有写权限），经命名管道交给它写、换服务器。
    // 它换好了在状态里告诉托盘，托盘这边（控制台）再换过去（见 winsvc::ipc 的 AgentStatus::server）
    #[cfg(windows)]
    if state.service_mode {
        let mut links = config::watch_link();
        state.send_to_service(winsvc::ipc::ToAgent::SetServer {
            server: choice.server.clone(),
            fingerprint: choice.fingerprint.clone(),
        })?;
        let applied = links.wait_for(|l| config::ServerChoice::of(l) == choice);
        if !matches!(
            tokio::time::timeout(Duration::from_secs(5), applied).await,
            Ok(Ok(_))
        ) {
            return Err(Problem::failed(
                "the Rete service didn't apply the new server settings (see its log)",
            ));
        }
        return server_config().await;
    }
    tauri::async_runtime::spawn_blocking(move || config::set_server(&choice))
        .await
        .map_err(Problem::failed)?
        .map_err(|e| Problem::failed(format!("{e:#}")))?;
    server_config().await
}

#[cfg(not(feature = "profile-agent"))]
/// 只改控制端的附加服务器，不触发主服务器的 watch_link 和被控端重连。
#[tauri::command]
#[cfg_attr(not(windows), allow(unused_variables))]
async fn set_relays(
    state: tauri::State<'_, AppState>,
    mut relays: Vec<config::relays::Relay>,
) -> Result<config::ServerConfig, Problem> {
    config::relays::validate(&mut relays, &config::link().server).map_err(Problem::failed)?;
    #[cfg(windows)]
    if state.service_mode {
        let mut changes = config::relays::watch();
        state.send_to_service(winsvc::ipc::ToAgent::SaveRelays {
            relays: relays.clone(),
        })?;
        let saved = changes.wait_for(|list| {
            list.len() == relays.len() && list.iter().zip(&relays).all(|(a, b)| a.same_settings(b))
        });
        if !matches!(
            tokio::time::timeout(Duration::from_secs(5), saved).await,
            Ok(Ok(_))
        ) {
            return Err(Problem::failed(
                "the Rete service didn't save the relay servers",
            ));
        }
        return server_config().await;
    }
    tauri::async_runtime::spawn_blocking(move || config::relays::save(relays))
        .await
        .map_err(Problem::failed)?
        .map_err(Problem::failed)?;
    server_config().await
}

#[cfg(not(feature = "profile-agent"))]
/// 主窗口切换界面语言
#[tauri::command]
async fn set_language(app: AppHandle, lang: Lang) -> Result<(), Problem> {
    let state = app.state::<AppState>();
    if i18n::set(lang) {
        info!(?lang, "switching UI language");
    }
    state.hub.send_modify(|_| {});

    #[cfg(windows)]
    if state.service_mode {
        if let Some(Hosting::Service(link)) = &state.services.lock().unwrap().host {
            if link.queue_language(lang) {
                return Ok(());
            }
        }
        return Err(Problem::failed(
            "couldn't queue the language preference for the Rete service",
        ));
    }

    // Save explicit choices even when they match the current language.
    match tauri::async_runtime::spawn_blocking(move || config::save_language(lang)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(e)) => {
            warn!("can't save the UI language: {e:#}");
            Err(Problem::failed("couldn't save the language preference"))
        }
        Err(e) => {
            warn!("language save task failed: {e}");
            Err(Problem::failed("couldn't save the language preference"))
        }
    }
}

#[cfg(not(feature = "profile-agent"))]
/// 主窗口切换外观（跟随系统 / 浅色 / 深色）
#[tauri::command]
async fn set_theme(app: AppHandle, theme: theme::Theme) -> Result<(), Problem> {
    apply_theme(&app, theme);
    #[cfg(windows)]
    if app.state::<AppState>().service_mode {
        return app
            .state::<AppState>()
            .send_to_service(winsvc::ipc::ToAgent::SetTheme { theme });
    }
    tauri::async_runtime::spawn_blocking(move || config::save_theme(theme))
        .await
        .map_err(Problem::failed)?
        .map_err(|e| Problem::failed(format!("{e:#}")))
}

#[cfg(not(feature = "profile-agent"))]
#[tauri::command]
async fn set_play_remote_sound(state: tauri::State<'_, AppState>, on: bool) -> Result<(), Problem> {
    state.play_remote_sound.store(on, Ordering::Relaxed);
    #[cfg(windows)]
    if state.service_mode {
        return state.send_to_service(winsvc::ipc::ToAgent::SetPlayRemoteSound { on });
    }
    let gate = match &state.services.lock().unwrap().host {
        Some(Hosting::InProcess(host)) => Some(host.gate().clone()),
        _ => None,
    };
    tauri::async_runtime::spawn_blocking(move || {
        config::save_play_remote_sound(on)?;
        if let Some(gate) = gate {
            let _ = gate.set_module_enabled("media.audio", on);
        }
        Ok::<(), anyhow::Error>(())
    })
    .await
    .map_err(Problem::failed)?
    .map_err(|e| Problem::failed(format!("{e:#}")))
}

#[cfg(not(feature = "profile-agent"))]
/// 只在打开设置 → 本机时列举显卡，不在主线程或每次刷新被控端状态时做。
#[tauri::command]
async fn virtual_display_gpus() -> Result<Vec<String>, Problem> {
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(host::virtual_display::gpu::names)
        .await
        .map_err(Problem::failed)?
        .map_err(|e| Problem::failed(format!("{e:#}")));
    #[cfg(not(windows))]
    Ok(Vec::new())
}

#[cfg(not(feature = "profile-agent"))]
mod macos_diagnostic_wire;
#[cfg(not(feature = "profile-agent"))]
use macos_diagnostic_wire::MacPermissionCheck;
#[cfg(not(feature = "profile-agent"))]
#[derive(Serialize)]
#[serde(untagged)]
enum HostStateResponse {
    View(status::HostView),
    Permissions(Option<MacPermissionCheck>),
    Windows(Option<windows_local_readiness::WindowsLocalReadiness>),
}
#[cfg(not(feature = "profile-agent"))]
/// 主窗口里"本机"显示的（之后的变化是 `host-changed` 事件）
#[tauri::command]
fn host_state(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, AppState>,
    permission_check: Option<bool>,
    windows_readiness: Option<bool>,
) -> HostStateResponse {
    host_state_response(
        permission_check,
        windows_readiness,
        window.label(),
        || host_view(&state),
        || {
            #[cfg(all(target_os = "macos", not(feature = "profile-controller")))]
            {
                if state.services.lock().unwrap().host.is_none() {
                    return None;
                }
                let (permissions, screen_denied) = host::macos::diagnostic_permissions();
                return Some(MacPermissionCheck::new(
                    permissions.screen,
                    permissions.input,
                    screen_denied,
                ));
            }
            #[cfg(not(all(target_os = "macos", not(feature = "profile-controller"))))]
            None
        },
        || windows_local_readiness::read_for_console(&window),
    )
}

#[cfg(not(feature = "profile-agent"))]
fn host_state_response(
    permission_check: Option<bool>,
    windows_readiness: Option<bool>,
    window_label: &str,
    view: impl FnOnce() -> status::HostView,
    check: impl FnOnce() -> Option<MacPermissionCheck>,
    readiness: impl FnOnce() -> Option<windows_local_readiness::WindowsLocalReadiness>,
) -> HostStateResponse {
    if windows_readiness == Some(true) && permission_check == Some(true) {
        HostStateResponse::Windows(None)
    } else if windows_readiness == Some(true) {
        HostStateResponse::Windows(readiness())
    } else if permission_check != Some(true) {
        HostStateResponse::View(view())
    } else if window_label == CONSOLE {
        HostStateResponse::Permissions(check())
    } else {
        HostStateResponse::Permissions(None)
    }
}

#[cfg(not(feature = "profile-agent"))]
fn host_view(state: &AppState) -> status::HostView {
    let hosting = state.services.lock().unwrap().host.is_some();
    status::HostView::of(&state.hub.borrow(), hosting)
}

#[cfg(all(
    debug_assertions,
    feature = "m1-fixture-intake",
    not(any(feature = "profile-agent", feature = "profile-controller"))
))]
/// Returns the in-process host gate that owns the M1 policy/approval seam.
///
/// M1 has no production approval server or background polling loop; system
/// service hosts receive the same intake through their in-process
/// `HostService`. The fixture intake commands report an error while the host
/// runs in the Windows service process.
fn in_process_m1_gate(
    state: &AppState,
) -> Result<std::sync::Arc<host::gate::DesktopGate>, Problem> {
    let gate = {
        let services = state
            .services
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match services.host.as_ref() {
            Some(Hosting::InProcess(service)) => Some(service.gate().clone()),
            _ => None,
        }
    };
    gate.ok_or_else(|| Problem::failed("the in-process Rete host is not running"))
}

// The five HostM1 Tauri commands below are fixture/debug-only. They trust
// caller-provided organization pins, public keys, session ids, request ids and
// `now`, so main-webview JS could otherwise forge verified policy or approval
// state. They compile only with the default-off `m1-fixture-intake` feature in
// debug builds, and are absent from controller/agent profiles and release
// production IPC. Trusted host/service callers use `HostM1`/`DesktopGate`
// in-process APIs directly. See docs/prd/M1-host-intake-boundary.md.

#[cfg(all(
    debug_assertions,
    feature = "m1-fixture-intake",
    not(any(feature = "profile-agent", feature = "profile-controller"))
))]
/// Fixture/debug-only Host M1 intake command: receives and verifies one frozen
/// policy bundle from caller-supplied verification inputs.
#[tauri::command]
async fn host_m1_receive_policy_bundle(
    state: tauri::State<'_, AppState>,
    intake: host::m1::PolicyBundleIntake,
) -> Result<host::m1::PolicyBundleReceipt, Problem> {
    let gate = in_process_m1_gate(&state)?;
    tauri::async_runtime::spawn_blocking(move || gate.receive_policy_bundle_intake(&intake))
        .await
        .map_err(Problem::failed)?
        .map_err(Problem::failed)
}

#[cfg(all(
    debug_assertions,
    feature = "m1-fixture-intake",
    not(any(feature = "profile-agent", feature = "profile-controller"))
))]
/// Fixture/debug-only Host M1 intake command: applies one verified approval
/// outcome supplied by the caller.
#[tauri::command]
async fn host_m1_apply_approval_outcome(
    state: tauri::State<'_, AppState>,
    intake: host::m1::ApprovalOutcomeIntake,
) -> Result<Option<host::m1::GrantBindingIntake>, Problem> {
    let gate = in_process_m1_gate(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        gate.apply_approval_intake(&intake)
            .map(host::m1::GrantBindingIntake::from)
    })
    .await
    .map_err(Problem::failed)
}

#[cfg(all(
    debug_assertions,
    feature = "m1-fixture-intake",
    not(any(feature = "profile-agent", feature = "profile-controller"))
))]
/// Fixture/debug-only Host M1 command: consumes a tracked approved grant
/// exactly once with caller-supplied or default time.
#[tauri::command]
async fn host_m1_consume_grant(
    state: tauri::State<'_, AppState>,
    binding: host::m1::GrantBindingIntake,
    now: Option<u64>,
) -> Result<host::m1::GrantConsumeView, Problem> {
    let gate = in_process_m1_gate(&state)?;
    let now = now.unwrap_or_else(rete_link::enforcement::unix_now);
    let binding: rete_approval::ApprovalGrantBinding = binding.into();
    tauri::async_runtime::spawn_blocking(move || gate.consume_grant(&binding, now))
        .await
        .map_err(Problem::failed)?
        .map(Into::into)
        .map_err(Problem::failed)
}

#[cfg(all(
    debug_assertions,
    feature = "m1-fixture-intake",
    not(any(feature = "profile-agent", feature = "profile-controller"))
))]
/// Fixture/debug-only Host M1 command: releases an unconsumed tracked grant.
#[tauri::command]
async fn host_m1_release_grant(
    state: tauri::State<'_, AppState>,
    request_id: [u8; 16],
    now: Option<u64>,
) -> Result<host::m1::GrantReleaseView, Problem> {
    let gate = in_process_m1_gate(&state)?;
    let now = now.unwrap_or_else(rete_link::enforcement::unix_now);
    tauri::async_runtime::spawn_blocking(move || gate.release_grant(request_id, now))
        .await
        .map_err(Problem::failed)?
        .map(Into::into)
        .map_err(Problem::failed)
}

#[cfg(all(
    debug_assertions,
    feature = "m1-fixture-intake",
    not(any(feature = "profile-agent", feature = "profile-controller"))
))]
/// Fixture/debug-only Host M1 command: expires tracked grants at or before the
/// caller-supplied or current time.
#[tauri::command]
async fn host_m1_expire_grants(
    state: tauri::State<'_, AppState>,
    now: Option<u64>,
) -> Result<host::m1::GrantExpiryView, Problem> {
    let gate = in_process_m1_gate(&state)?;
    let now = now.unwrap_or_else(rete_link::enforcement::unix_now);
    tauri::async_runtime::spawn_blocking(move || gate.expire_grants(now))
        .await
        .map_err(Problem::failed)
        .map(Into::into)
}

#[cfg(not(feature = "profile-agent"))]
/// Text chat for viewing and operating the current local desktop session in the main window (console) (#159, requires RETE_SESSION_CHAT=1).
/// Only ordinary desktop sessions in this process are available; unsupported builds return disabled.
#[tauri::command]
fn session_chat(
    window: tauri::WebviewWindow,
    session_id: String,
    action: String,
    epoch: Option<String>,
    text: Option<String>,
) -> Result<serde_json::Value, String> {
    if window.label() != CONSOLE {
        return Err("session chat is only available in the console window".into());
    }
    #[cfg(feature = "profile-controller")]
    {
        let _ = (&session_id, &action, &epoch, &text);
        Err("session chat is disabled in this build".into())
    }
    #[cfg(not(feature = "profile-controller"))]
    {
        crate::host::live_chat::LiveChat::command(&session_id, &action, epoch.as_deref(), text.as_deref())
    }
}

#[cfg(not(feature = "profile-agent"))]
/// 仅主窗口可查看本机终端，不走控制端 WebSocket，也不向其他窗口广播。
#[cfg(not(any(feature = "test-no-terminal", feature = "profile-controller")))]
#[tauri::command]
async fn read_terminal(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, AppState>,
    number: u32,
    offset: u64,
) -> Result<Option<host::terminal::TerminalChunk>, Problem> {
    if window.label() != CONSOLE {
        return Err(Problem::NoSession);
    }
    #[cfg(windows)]
    if state.service_mode {
        let reply = match &state.services.lock().unwrap().host {
            Some(Hosting::Service(link)) => link.read_terminal(number, offset),
            _ => return Err(Problem::NoSession),
        };
        return tokio::time::timeout(Duration::from_secs(3), reply)
            .await
            .map_err(Problem::failed)?
            .map_err(Problem::failed);
    }
    #[cfg(not(windows))]
    let _ = state;
    Ok(host::terminal::read(number, offset))
}

#[cfg(not(feature = "profile-agent"))]
/// 主窗口里对本机和 Rete 本身的操作（见 [`Action`]）
#[tauri::command]
fn app_action(app: AppHandle, window: tauri::WebviewWindow, action: Action) -> Result<(), Problem> {
    #[cfg(rete_managed_otp_policy)]
    if let Action::OpenOtpPanel { register, korean } = action {
        let accepted = window.label() == CONSOLE
            && window.as_ref().window().label() == CONSOLE
            && crate::totp::panel::open(window, register, korean);
        return accepted.then_some(()).ok_or(Problem::NoSession);
    }
    #[cfg(rete_managed_otp_policy)]
    if let Some(result) = otp_owner_action::dispatch(window.label(), &action) {
        return result;
    }
    // 可能允许免本机确认的共享方式只在本机主窗口里设置。
    #[cfg(target_os = "linux")]
    if matches!(action, Action::SetWaylandMode { .. }) && window.label() != CONSOLE {
        return Ok(());
    }
    #[cfg(all(
        target_os = "macos",
        feature = "profile-full",
        not(feature = "profile-controller")
    ))]
    if let Action::OpenPermission { pane } = action {
        use host::macos::PrivacyPane;

        let review_pane = match pane {
            PermissionPane::ReviewScreen => Some(PrivacyPane::ScreenRecording),
            PermissionPane::ReviewInput => Some(PrivacyPane::Accessibility),
            PermissionPane::Screen | PermissionPane::Input => None,
        };
        if let Some(review_pane) = review_pane {
            let hosting = app
                .state::<AppState>()
                .services
                .lock()
                .unwrap()
                .host
                .is_some();
            authorize_permission_review(window.label(), hosting)?;
            host::macos::review_privacy_settings(review_pane);
            return Ok(());
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = window;
    do_action(&app, action);
    Ok(())
}

#[cfg(all(
    target_os = "macos",
    feature = "profile-full",
    not(any(feature = "profile-agent", feature = "profile-controller"))
))]
fn authorize_permission_review(window_label: &str, hosting: bool) -> Result<(), Problem> {
    if window_label == CONSOLE && hosting {
        Ok(())
    } else {
        Err(Problem::NoSession)
    }
}

#[cfg(not(feature = "profile-agent"))]
/// 控制台和控制端服务之间的 WebSocket 地址：会话、画面、声音都走它，不走 Tauri 的 IPC（见 [`console`]）
#[tauri::command]
async fn console_url(app: AppHandle, state: tauri::State<'_, AppState>) -> Result<String, Problem> {
    state
        .console
        .get_or_try_init(|| console::listen(app.clone()))
        .await
        .cloned()
        .map_err(Problem::failed)
}

#[cfg(not(feature = "profile-agent"))]
/// 读取本机剪贴板文本（用于"粘贴到远端"）
#[tauri::command]
fn clipboard_text() -> Result<String, Problem> {
    clipboard::get_text().map_err(|_| Problem::NoClipboardText)
}

#[cfg(not(feature = "profile-agent"))]
/// 控制台窗口进入 / 退出全屏（各系统要额外处理的地方见 [`fullscreen`]）
#[tauri::command]
fn set_fullscreen(window: tauri::WebviewWindow, on: bool) -> Result<(), Problem> {
    fullscreen::set(&window, on).map_err(Problem::failed)
}

#[cfg(not(feature = "profile-agent"))]
/// 控制台窗口是不是全屏（包括 macOS 上自己铺满屏幕的全屏，见 [`fullscreen`]）
#[tauri::command]
fn window_fullscreen(window: tauri::Window) -> Result<bool, Problem> {
    fullscreen::is_on(&window).map_err(Problem::failed)
}

#[cfg(not(feature = "profile-agent"))]
/// 把系统指针移到控制台网页里的 (x, y)（物理像素）。移不了时返回错误，界面改为持续滚动（见 [`pointer`]）
#[tauri::command]
fn warp_pointer(window: tauri::WebviewWindow, x: f64, y: f64) -> Result<(), Problem> {
    pointer::warp(&window, x, y).map_err(|e| Problem::failed(format!("{e:#}")))
}

#[cfg(not(feature = "profile-agent"))]
/// 弹出窗口进入 / 退出全屏（控制台调用，按 label 找窗口，见 [`popout`]）
#[tauri::command]
fn popout_set_fullscreen(app: AppHandle, label: String, on: bool) -> Result<(), Problem> {
    match popout::window(&app, &label) {
        Some(w) => fullscreen::set_native(&w, on).map_err(Problem::failed),
        None => Ok(()),
    }
}

#[cfg(not(feature = "profile-agent"))]
/// 弹出窗口是不是全屏（已经关掉了的算不是）
#[tauri::command]
fn popout_fullscreen(app: AppHandle, label: String) -> Result<bool, Problem> {
    match popout::window(&app, &label) {
        Some(w) => w.is_fullscreen().map_err(Problem::failed),
        None => Ok(false),
    }
}

#[cfg(not(feature = "profile-agent"))]
/// 把弹出窗口拿到前面（最小化了的先还原）
#[tauri::command]
fn popout_focus(app: AppHandle, label: String) -> Result<(), Problem> {
    if let Some(w) = popout::window(&app, &label) {
        let _ = w.unminimize();
        w.set_focus().map_err(Problem::failed)?;
    }
    Ok(())
}

#[cfg(not(feature = "profile-agent"))]
/// 关掉弹出窗口
#[tauri::command]
fn popout_close(app: AppHandle, label: String) -> Result<(), Problem> {
    match popout::window(&app, &label) {
        Some(w) => w.destroy().map_err(Problem::failed),
        None => Ok(()),
    }
}

#[cfg(not(feature = "profile-agent"))]
#[tauri::command]
fn popout_app(app: AppHandle, label: String, action: popout::AppAction) -> Result<(), Problem> {
    popout::app_action(&app, &label, action).map_err(Problem::failed)
}

#[cfg(not(feature = "profile-agent"))]
/// 自动更新的状态（控制台的设置里显示；之后的变化是 `update-changed` 事件）
#[tauri::command]
fn update_status(state: tauri::State<'_, AppState>) -> update::UpdateStatus {
    state.hub.borrow().update.clone()
}

#[cfg(not(feature = "profile-agent"))]
/// 马上检查更新
#[tauri::command]
fn update_check(state: tauri::State<'_, AppState>) {
    if let Some(u) = state.updater.get() {
        u.check();
    }
}

#[cfg(not(feature = "profile-agent"))]
/// 下载、安装找到的新版本（这一份不能自己装时打开发布页面）
#[tauri::command]
fn update_install(state: tauri::State<'_, AppState>) {
    if let Some(u) = state.updater.get() {
        u.install();
    }
}

#[cfg(not(feature = "profile-agent"))]
/// 在浏览器里打开发布页面（新版本的更新说明）
#[tauri::command]
fn update_open_page(state: tauri::State<'_, AppState>) {
    if let Some(u) = state.updater.get() {
        u.open_page();
    }
}

#[cfg(not(feature = "profile-agent"))]
#[tauri::command]
fn update_set_channel(state: tauri::State<'_, AppState>, channel: update::Channel) {
    if let Some(u) = state.updater.get() {
        u.set_source(Some(channel), None);
        save_update_prefs(&state);
    }
}

#[cfg(not(feature = "profile-agent"))]
#[tauri::command]
fn update_set_proxy(state: tauri::State<'_, AppState>, proxy: String) -> Result<(), ()> {
    let prefix = update::normalize_proxy(&proxy).ok_or(())?;
    let u = state.updater.get().ok_or(())?;
    if state.hub.borrow().update.proxy.is_none() {
        return Err(());
    }
    u.set_source(None, Some(prefix));
    save_update_prefs(&state);
    Ok(())
}

#[cfg(not(feature = "profile-agent"))]
#[tauri::command]
fn update_set_auto_check(state: tauri::State<'_, AppState>, on: bool) {
    if let Some(u) = state.updater.get() {
        u.set_auto_check(on);
        save_update_prefs(&state);
    }
}

#[cfg(all(
    any(feature = "vault-one-password", feature = "vault-bitwarden"),
    target_os = "macos",
    not(feature = "profile-agent"),
    any(feature = "profile-full", feature = "profile-controller")
))]
/// Whether this webview may drive desktop vault settings (#115). Only the
/// console window may ask; selections, bindings, removals and tests also
/// require the console to be visible and focused in the foreground.
fn vault_ipc_allowed(window: &tauri::WebviewWindow, action: &str) -> bool {
    if window.label() != CONSOLE || window.as_ref().window().label() != CONSOLE {
        return false;
    }
    if matches!(action, "status" | "cancel") {
        return true;
    }
    window.is_visible().unwrap_or(false)
        && !window.is_minimized().unwrap_or(true)
        && window.is_focused().unwrap_or(false)
}

#[cfg(all(
    any(feature = "vault-one-password", feature = "vault-bitwarden"),
    target_os = "macos",
    not(feature = "profile-agent"),
    any(feature = "profile-full", feature = "profile-controller")
))]
const MAX_VAULT_SERVER_BYTES: usize = 512;

#[cfg(all(
    any(feature = "vault-one-password", feature = "vault-bitwarden"),
    target_os = "macos",
    not(feature = "profile-agent"),
    any(feature = "profile-full", feature = "profile-controller")
))]
fn vault_request_has_only(request: &serde_json::Value, fields: &[&str]) -> bool {
    let Some(object) = request.as_object() else {
        return false;
    };
    object.len() == fields.len() && fields.iter().all(|field| object.contains_key(*field))
}

#[cfg(all(
    any(feature = "vault-one-password", feature = "vault-bitwarden"),
    target_os = "macos",
    not(feature = "profile-agent"),
    any(feature = "profile-full", feature = "profile-controller")
))]
fn vault_test_request_valid(request: &serde_json::Value) -> bool {
    if !vault_request_has_only(request, &["action", "server", "code"])
        || request.get("action").and_then(serde_json::Value::as_str) != Some("test")
    {
        return false;
    }
    let Some(server) = request
        .get("server")
        .and_then(serde_json::Value::as_str)
    else {
        return false;
    };
    let Some(code) = request.get("code").and_then(serde_json::Value::as_str) else {
        return false;
    };
    server.len() <= MAX_VAULT_SERVER_BYTES && crate::devices::valid_code(code)
}

#[cfg(all(
    any(feature = "vault-one-password", feature = "vault-bitwarden"),
    target_os = "macos",
    not(feature = "profile-agent"),
    any(feature = "profile-full", feature = "profile-controller")
))]
fn vault_action_only_request_valid(request: &serde_json::Value, action: &str) -> bool {
    matches!(action, "status" | "cancel")
        && vault_request_has_only(request, &["action"])
        && request.get("action").and_then(serde_json::Value::as_str) == Some(action)
}

#[cfg(all(
    any(feature = "vault-one-password", feature = "vault-bitwarden"),
    target_os = "macos",
    not(feature = "profile-agent"),
    any(feature = "profile-full", feature = "profile-controller")
))]
/// Sole desktop vault settings IPC (#115): `{ request }` with a closed action
/// set. Only closed error strings cross IPC; no IDs, references or secrets
/// are echoed, and every success returns the current snapshot.
#[tauri::command]
async fn vault_settings(
    app: AppHandle,
    window: tauri::WebviewWindow,
    request: serde_json::Value,
) -> Result<serde_json::Value, String> {
    use crate::credential_vault::{desktop_store, desktop_use};

    fn closed(error: &'static str) -> String {
        error.to_owned()
    }
    let action = match request.get("action").and_then(serde_json::Value::as_str) {
        Some("status") => "status",
        Some("select") => "select",
        Some("bind") => "bind",
        Some("remove") => "remove",
        Some("test") => "test",
        Some("cancel") => "cancel",
        _ => return Err(closed("invalid")),
    };
    if !vault_ipc_allowed(&window, action) {
        return Err(closed("denied"));
    }
    if action == "test" && !vault_test_request_valid(&request) {
        return Err(closed("invalid"));
    }
    if matches!(action, "status" | "cancel")
        && !vault_action_only_request_valid(&request, action)
    {
        return Err(closed("invalid"));
    }
    match action {
        "test" => {
            let server = request
                .get("server")
                .and_then(serde_json::Value::as_str)
                .ok_or_else(|| closed("invalid"))?
                .to_owned();
            let code = request
                .get("code")
                .and_then(serde_json::Value::as_str)
                .ok_or_else(|| closed("invalid"))?
                .to_owned();
            let start = desktop_use::epoch();
            tauri::async_runtime::spawn_blocking(move || {
                desktop_use::test(&app, &server, &code, start).map_err(closed)
            })
            .await
            .map_err(|_| closed("failed"))??;
            tauri::async_runtime::spawn_blocking(|| {
                desktop_store::apply(serde_json::json!({ "action": "status" }))
            })
            .await
            .map_err(|_| closed("failed"))?
            .map_err(closed)
        }
        "cancel" => {
            desktop_use::cancel();
            tauri::async_runtime::spawn_blocking(|| {
                desktop_store::apply(serde_json::json!({ "action": "status" }))
            })
                .await
                .map_err(|_| closed("failed"))?
                .map_err(closed)
        }
        "status" => tauri::async_runtime::spawn_blocking(move || desktop_store::apply(request))
            .await
            .map_err(|_| closed("failed"))?
            .map_err(closed),
        _ => tauri::async_runtime::spawn_blocking(move || {
            let snapshot = desktop_store::apply(request);
            // A committed selection or binding change invalidates in-flight
            // vault uses so they cannot finish against stale state.
            if snapshot.is_ok() {
                desktop_use::cancel();
            }
            snapshot
        })
        .await
        .map_err(|_| closed("failed"))?
        .map_err(closed),
    }
}

// ───────────────────────────── 入口 ─────────────────────────────

/// Read installation and service readiness for the Windows full desktop build.
pub fn windows_install_readiness() -> Option<(&'static str, &'static str)> {
    #[cfg(all(
        windows,
        feature = "profile-full",
        not(any(feature = "profile-agent", feature = "profile-controller"))
    ))]
    return Some(winsvc::readiness::read());
    #[cfg(not(all(
        windows,
        feature = "profile-full",
        not(any(feature = "profile-agent", feature = "profile-controller"))
    )))]
    None
}
#[cfg(not(feature = "profile-agent"))]
pub fn run() {
    // Windows：安装程序给卸载程序的环境变量不往下传（见 winsvc::forget_installer_env）
    #[cfg(windows)]
    winsvc::forget_installer_env();
    // Windows：安装包和服务管理器用的命令行（--install、--service、--agent……）
    #[cfg(windows)]
    if let Some(code) = winsvc::cli() {
        std::process::exit(code);
    }
    // macOS：被控端起来看、换补屏的虚拟显示器的模式的子进程（见 host::virtual_display）
    #[cfg(target_os = "macos")]
    if let Some(code) = host::virtual_display::cli() {
        std::process::exit(code);
    }
    init_logging();
    // Windows：为所有用户安装的 Rete 由系统服务运行被控端；仅为当前用户安装的（没有系统服务）和调试构建直接运行时
    // 一样，被控端在本进程里运行。发布版没有安装时不能运行，提示运行安装程序
    #[cfg(windows)]
    let service_mode = winsvc::installed_here();
    #[cfg(windows)]
    let user_install = !service_mode && winsvc::user::installed_here();
    #[cfg(all(windows, not(debug_assertions)))]
    if !service_mode && !user_install {
        winsvc::show_not_installed();
        return;
    }
    // 这台电脑（被别的用户）为所有用户安装了 Rete：被控端在它的系统服务里运行，仅为当前用户安装的这一份让开
    // （否则两个被控端同时运行）。在占用单实例之前检查：登录时两份一起启动的话，不能挡住为所有用户安装的那份托盘
    #[cfg(windows)]
    if user_install && winsvc::service_present() {
        winsvc::user::step_aside();
        return;
    }
    // 被控端在本进程里运行：双显卡电脑上桌面复制要找对显卡，在用到 DXGI 之前（见 host::capture::ignore_gpu_preference）
    #[cfg(windows)]
    if !service_mode {
        host::capture::ignore_gpu_preference();
    }
    #[cfg(not(windows))]
    let service_mode = false;
    // 自动更新：这一份是怎么装的，决定能不能自己装新版本（见 update::Target）
    #[cfg(windows)]
    let update_target = update::Target::detect(service_mode, user_install);
    #[cfg(not(windows))]
    let update_target = update::Target::detect(service_mode, false);
    // 登录时自动启动的（Windows 的 Run 项带着它）：只在托盘里，不打开主窗口
    let background = std::env::args().skip(1).any(|a| a == BACKGROUND_ARG);
    // 旧的登录启动项不能代替用户主动打开托盘，否则被控端会把它当成允许上线的依据。
    #[cfg(windows)]
    if service_mode && background && !config::settings().autostart {
        return;
    }
    let Some(instance) = single_instance::acquire(!background) else {
        // 已经有一个实例在运行（托盘里）：请它打开主窗口（用户打开的话），这一个退出
        return;
    };
    // 配置文件由本进程维护（Windows 安装版由服务里的被控端维护，见 winsvc::agent）：
    // 不存在时按默认配置生成，运行中被删掉了也会重新生成
    if !service_mode {
        if let Err(e) = config::ensure_file() {
            warn!("can't create the configuration file: {e:#}");
        }
        config::keep_file();
    }
    // 仅为当前用户安装：按 config.toml 设置登录时自动启动（手动改过配置文件的话以文件为准，也顺带更新程序的位置）
    #[cfg(windows)]
    let user_autostart = user_install.then(|| {
        let on = config::settings().autostart;
        if let Err(e) = winsvc::user::apply_autostart(on) {
            warn!("can't apply the autostart setting: {e:#}");
        }
        on
    });
    enable_dpi_awareness();
    // 先清理上次残留的目录，再创建本次的（同一个前缀）
    ephemeral::sweep_stale();
    #[cfg(target_os = "macos")]
    if let Err(e) = host::mic::cleanup_stale() {
        warn!("removing a stale virtual microphone: {e}");
    }
    #[cfg(target_os = "linux")]
    ephemeral::isolate_caches();
    // Linux：上次被强制结束时留下的剪贴板文件挂载点（FUSE）
    #[cfg(target_os = "linux")]
    clipfiles::linux::sweep_stale();

    let hub = status::new_hub();
    hub.send_modify(|s| s.update = update::initial(&update_target));
    #[cfg(windows)]
    hub.send_modify(|s| s.user_autostart = user_autostart);
    #[cfg(target_os = "macos")]
    clipfiles::macos::init(&hub);
    #[cfg(target_os = "macos")]
    awdl::init(&hub);
    let settings = config::settings();
    if let Some(lang) = settings.language {
        i18n::set(lang);
    }
    let app = tauri::Builder::default()
        .manage(AppState {
            hub: hub.clone(),
            services: Mutex::default(),
            console_opening: AtomicBool::new(false),
            console_size: Default::default(),
            webview_dirs: Mutex::default(),
            service_mode,
            console: Default::default(),
            updater: Default::default(),
            theme: Mutex::new(settings.theme),
            play_remote_sound: AtomicBool::new(settings.play_remote_sound),
        })
        .invoke_handler(tauri::generate_handler![
            #[cfg(rete_managed_app_lock)]
            app_lock::verify_app_owner,
            console_url,
            session_tools::session_ocr_config,
            session_tools::session_ocr_run,
            session_tools::session_print_pdf,
            tailscale::tailscale_peers,
            #[cfg(target_os = "macos")]
            tailscale::tailscale_login,
            #[cfg(target_os = "macos")]
            tailscale::accounts::tailscale_accounts,
            #[cfg(target_os = "macos")]
            tailscale::accounts::tailscale_switch_account,
            #[cfg(target_os = "macos")]
            tailscale::accounts::tailscale_add_account,
            set_language,
            set_theme,
            wallpaper::wallpaper_load,
            wallpaper::wallpaper_save,
            set_play_remote_sound,
            host_state,
            #[cfg(all(
                debug_assertions,
                feature = "m1-fixture-intake",
                not(any(feature = "profile-agent", feature = "profile-controller"))
            ))]
            host_m1_receive_policy_bundle,
            #[cfg(all(
                debug_assertions,
                feature = "m1-fixture-intake",
                not(any(feature = "profile-agent", feature = "profile-controller"))
            ))]
            host_m1_apply_approval_outcome,
            #[cfg(all(
                debug_assertions,
                feature = "m1-fixture-intake",
                not(any(feature = "profile-agent", feature = "profile-controller"))
            ))]
            host_m1_consume_grant,
            #[cfg(all(
                debug_assertions,
                feature = "m1-fixture-intake",
                not(any(feature = "profile-agent", feature = "profile-controller"))
            ))]
            host_m1_release_grant,
            #[cfg(all(
                debug_assertions,
                feature = "m1-fixture-intake",
                not(any(feature = "profile-agent", feature = "profile-controller"))
            ))]
            host_m1_expire_grants,
            #[cfg(not(any(feature = "test-no-terminal", feature = "profile-controller")))]
            read_terminal,
            session_chat,
            virtual_display_gpus,
            app_action,
            clipboard_text,
            set_fullscreen,
            window_fullscreen,
            warp_pointer,
            popout_set_fullscreen,
            popout_fullscreen,
            popout_focus,
            popout_close,
            popout_app,
            devices_load,
            devices_save,
            #[cfg(all(
                any(feature = "vault-one-password", feature = "vault-bitwarden"),
                target_os = "macos",
                not(feature = "profile-agent"),
                any(feature = "profile-full", feature = "profile-controller")
            ))]
            vault_settings,
            server_config,
            set_server_config,
            set_relays,
            update_status,
            update_check,
            update_install,
            update_open_page,
            update_set_channel,
            update_set_proxy,
            update_set_auto_check,
        ])
        .setup(move |app| {
            #[cfg(windows)]
            app.wry_plugin(fullscreen::SeparateFullscreen);
            let handle = app.handle().clone();
            // macOS：第一次从"应用程序"文件夹运行（在 login_item_startup 记下 autostart 之前看）
            #[cfg(target_os = "macos")]
            let first_run = config::autostart_default_pending();
            if tray::available() {
                tray::create(&handle)?;
            }
            #[cfg(target_os = "linux")]
            exit_on_signals(handle.clone());
            // Windows：安装包升级、卸载这一份 Rete 时让托盘退出（见 winsvc::watch_quit）
            #[cfg(windows)]
            {
                let h = handle.clone();
                winsvc::watch_quit(move || h.exit(0));
            }
            // 仅调试构建：只当控制端，方便开发时调试控制端：直接打开控制台，不启动本进程里的被控端。
            // 同一台机器上调试用的 headless_host 和它读的是同一个配置文件、取回的是同一个控制码，
            // 两个被控端一起登记会在服务器上互相顶替
            let dev_controller =
                cfg!(debug_assertions) && crate::env_compat::var_os("DEV_CONTROLLER").is_some();
            // 被控端一直运行，打开控制台也不停
            let hosting = if service_mode {
                Some(start_service_link(&handle, &hub))
            } else if dev_controller || cfg!(feature = "profile-controller") {
                None
            } else {
                Some(Hosting::InProcess(HostService::start(
                    hub.clone(),
                    HostCode::default(),
                )))
            };
            app.state::<AppState>().services.lock().unwrap().host = hosting;
            // 自动更新：macOS / Linux 换好了新版本之后退出（重新打开已经安排好了）；
            // Windows 由安装包停下这一份、装好后重新打开托盘
            let h = handle.clone();
            if let Some(u) = update::start(hub.clone(), update_target, move || h.exit(0)) {
                let _ = app.state::<AppState>().updater.set(u);
            }
            // M4 product checker: evaluate the offline ui.branding token at
            // startup and periodically so an expiry transition dispatches the
            // seed OnEntitlementExpire hook while the app is running.
            tauri::async_runtime::spawn(async move {
                loop {
                    let _ = entitlement::current_status();
                    tokio::time::sleep(Duration::from_secs(60)).await;
                }
            });
            // 用户打开了 Rete：打开主窗口；登录时自动启动的只在托盘里。macOS 是菜单栏程序，登录时自动启动分辨不出来，
            // 只在第一次运行时打开（之后在访达里再打开一次 Rete 时打开，见下面的 RunEvent::Reopen）
            #[cfg(not(target_os = "macos"))]
            let show = !background;
            #[cfg(target_os = "macos")]
            let show = !background && first_run;
            if dev_controller || show {
                open_console(&handle);
            }
            #[cfg(target_os = "macos")]
            {
                // 辅助功能即使只是查询也可能先在系统设置里登记。等录屏请求发出后再启动监视，
                // 托盘和主页都用它发出的状态。只当控制端时不查询、不请求被控端权限。
                if !dev_controller {
                    let h = hub.clone();
                    host::macos::request_screen_then(move || watch_permissions(h));
                }
                login_item_startup(hub.clone());
            }

            // 状态（或界面语言）变化 → 刷新托盘 / 通知主窗口
            let mut rx = hub.subscribe();
            tauri::async_runtime::spawn(async move {
                let mut lang = None;
                let mut update = None;
                let mut host = None;
                loop {
                    let st = rx.borrow_and_update().clone();
                    tray::refresh(&handle, &st);
                    // 主窗口的"本机"：只在变了的时候发（主窗口打开时自己取一次，见 host_state）
                    let view = host_view(&handle.state::<AppState>());
                    if host.as_ref() != Some(&view) {
                        let _ = handle.emit_to(CONSOLE, "host-changed", &view);
                        host = Some(view);
                    }
                    let cur = i18n::current();
                    if lang.replace(cur) != Some(cur) {
                        if let Some(w) = handle.get_webview_window(CONSOLE) {
                            let _ = w.set_title(&console_title());
                        }
                        let _ = handle.emit_to(CONSOLE, "lang-changed", cur);
                    }
                    if update.as_ref() != Some(&st.update) {
                        let _ = handle.emit_to(CONSOLE, "update-changed", &st.update);
                        update = Some(st.update);
                    }
                    if rx.changed().await.is_err() {
                        break;
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == CONSOLE {
                match event {
                    WindowEvent::Resized(size) => window_size::resized(window, *size),
                    WindowEvent::Destroyed => on_console_destroyed(window.app_handle()),
                    _ => {}
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("can't initialize Tauri");
    // 用户又打开了一次 Rete（这一个已经在托盘里运行）：打开主窗口
    {
        let h = app.handle().clone();
        instance.on_activate(move || {
            let handle = h.clone();
            let _ = h.run_on_main_thread(move || open_console(&handle));
        });
    }
    // 单实例一直占到进程退出。仅为当前用户安装时交给下面的检查：运行中别的用户为所有用户安装了 Rete 的话，
    // 这一份让开，那时提前放开
    #[cfg(windows)]
    let instance = if user_install {
        watch_service_installed(app.handle().clone(), instance);
        None
    } else {
        Some(instance)
    };
    let _instance = instance;
    // macOS：启动后只有菜单栏图标，程序坞里没有图标；打开主窗口时才显示。
    // 打包的 .app 在 Info.plist 里声明了 LSUIElement，这里是给直接运行的可执行文件用的
    #[cfg(target_os = "macos")]
    let app = {
        let mut app = app;
        app.set_activation_policy(tauri::ActivationPolicy::Accessory);
        app
    };

    app.run(|app, event| match event {
        // 托盘程序：关闭所有窗口时不退出
        RunEvent::ExitRequested {
            code: None, api, ..
        } => api.prevent_exit(),
        // macOS：在访达、启动台里又打开了一次 Rete（系统不启动第二个，而是告诉这一个）、点了程序坞里的图标
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => open_console(app),
        RunEvent::Exit => {
            // 直接退出时主窗口可能还开着，不能等 Destroyed 的后台任务。
            window_size::save(app);
            EXITING.store(true, Ordering::Release);
            let state = app.state::<AppState>();
            {
                let mut sv = state.services.lock().unwrap();
                sv.host = None;
                sv.controller = None;
            }
            // 还有远程控制就当它结束了：先锁屏（见 host::ending），
            // 再让虚拟显示器恢复原样（被控端在本进程里运行时；没用过它就什么也不做）
            host::ending::shutdown();
            host::virtual_display::shutdown();
            popout::close_all(app);
            if let Some(w) = app.get_webview_window(CONSOLE) {
                let _ = w.destroy();
            }
            let dirs: Vec<PathBuf> = std::mem::take(&mut *state.webview_dirs.lock().unwrap());
            for d in dirs {
                ephemeral::remove_with_retry(&d, Duration::from_secs(3));
            }
            #[cfg(target_os = "macos")]
            if let Err(e) = clipfiles::macos::shutdown() {
                warn!("cleaning up received files: {e}");
            }
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            if let Err(e) = host::mic::shutdown() {
                warn!("stopping the virtual microphone: {e}");
            }
            // Linux：对方复制的文件所在的 FUSE 文件系统。挂载在静态变量里，退出时不会自己卸
            #[cfg(target_os = "linux")]
            clipfiles::linux::shutdown();
            // Linux：托盘图标、GStreamer 缓存所在的目录（内存盘 XDG_RUNTIME_DIR 里），退出时删掉
            #[cfg(target_os = "linux")]
            ephemeral::remove_with_retry(&ephemeral::process_dir(), Duration::from_secs(1));
        }
        _ => {}
    });
}

#[cfg(not(feature = "profile-agent"))]
/// Windows 安装版：被控端在系统服务里运行。打开 Rete 时服务没有运行就启动它；服务停止后托盘也退出。
#[cfg(windows)]
fn start_service_link(app: &AppHandle, hub: &StatusHub) -> Hosting {
    hub.send_modify(|s| {
        s.service = Some(status::ServiceStatus {
            connected: false,
            phase: status::ServicePhase::Unknown,
            autostart: config::settings().autostart,
        })
    });
    std::thread::spawn(|| {
        if let Err(e) = winsvc::start() {
            warn!("can't start the Rete service: {e:#}");
        }
    });
    // 剪贴板里的文件：替服务里的被控端（SYSTEM）放进剪贴板、以登录的用户的身份读文件（见 winsvc::clip）
    // 任务一直跑到进程退出（不等它）
    drop(winsvc::clip::start_tray());
    let app = app.clone();
    Hosting::Service(winsvc::ipc::AgentLink::start(hub.clone(), move || {
        app.exit(0)
    }))
}

#[cfg(not(feature = "profile-agent"))]
/// Windows 仅为当前用户安装：每隔一会儿看看这台电脑是不是（被别的用户）为所有用户安装了 Rete。
/// 装了的话这一份让开（不能两个被控端同时运行），先把占着的、看得到的东西都放掉，再问用户要不要卸载这一份，然后退出：
/// * 停下本进程里的被控端和控制端，不再写配置文件；
/// * 关掉控制台、弹出窗口，拿掉托盘图标：被控端停了，菜单里的控制码、连接状态都不对了；
/// * 放开单实例（`instance`）：问的时候为所有用户安装的那份托盘就能打开了（例如那边安装程序的完成页上点"运行 Rete"）
#[cfg(windows)]
fn watch_service_installed(app: AppHandle, instance: single_instance::Guard) {
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(Duration::from_secs(15));
            if winsvc::service_present() {
                break;
            }
        }
        info!("Rete got installed for all users, this copy steps aside");
        EXITING.store(true, Ordering::Release);
        {
            let state = app.state::<AppState>();
            let mut sv = state.services.lock().unwrap();
            sv.host = None;
            sv.controller = None;
        }
        config::freeze();
        // 窗口和托盘图标要在主线程上关，关完了再往下走（主线程卡住的话最多等几秒）
        let (closed, wait) = std::sync::mpsc::channel();
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            popout::close_all(&handle);
            if let Some(w) = handle.get_webview_window(CONSOLE) {
                let _ = w.destroy();
            }
            tray::remove(&handle);
            let _ = closed.send(());
        });
        let _ = wait.recv_timeout(Duration::from_secs(5));
        instance.release();
        winsvc::user::step_aside();
        app.exit(0);
    });
}

#[cfg(not(feature = "profile-agent"))]
#[cfg(not(windows))]
fn start_service_link(_app: &AppHandle, _hub: &StatusHub) -> Hosting {
    unreachable!("the host only runs as a service on Windows")
}

#[cfg(not(feature = "profile-agent"))]
/// macOS：屏幕录制、辅助功能权限变化时刷新托盘和主页的未授权提示。
#[cfg(target_os = "macos")]
fn watch_permissions(hub: StatusHub) {
    tauri::async_runtime::spawn(async move {
        let mut last = None;
        let mut startup = host::macos::StartupPrompt::default();
        while !EXITING.load(Ordering::Acquire) {
            let now = host::macos::permissions();
            if last != Some(now) {
                info!(screen = now.screen, input = now.input, "macOS permissions");
                last = Some(now);
                hub.send_modify(|st| st.missing_permissions = status::Permissions::missing(now));
                if startup.should_request_input(now) {
                    dispatch2::DispatchQueue::main()
                        .exec_async(host::macos::request_input_if_needed);
                }
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    });
}

#[cfg(not(feature = "profile-agent"))]
/// 查询 SMAppService.status 可能让 backgroundtaskmanagementd 重读整个可执行文件（#194）。
/// 不跟着权限轮询，只在用户查看“设置 → 本机”时同步系统里的改动，不重新登记。
#[cfg(target_os = "macos")]
fn refresh_login_item(hub: StatusHub) {
    login_item::run_async(move || {
        let before = hub.borrow().login_item;
        if before.is_none() {
            return;
        }
        let item = login_item::state();
        if item == before {
            return;
        }
        info!(state = ?item, "open at login changed in System Settings");
        if let Some(s) = item {
            record_login_item(s);
        }
        hub.send_modify(|st| st.login_item = item);
    });
}

#[cfg(not(feature = "profile-agent"))]
/// macOS：启动时查一下登录时自动启动的状态。第一次从"应用程序"文件夹运行时（config.toml 里还没有 `autostart`）
/// 和 Windows 一样默认打开，只做这一次：之后用户在菜单或者系统设置里关掉了就一直关着（见 [`login_item`]）。
#[cfg(target_os = "macos")]
fn login_item_startup(hub: StatusHub) {
    use login_item::State;
    login_item::run_async(move || {
        let mut state = login_item::state();
        if config::autostart_default_pending() {
            match state {
                Some(State::Off) => match login_item::set(true, false) {
                    Ok(s) => {
                        info!(state = ?s, "open at login: on by default (first run from the Applications folder)");
                        record_login_item(s);
                        state = Some(s);
                    }
                    // 没记下来：下次启动再试
                    Err(e) => warn!("{e}"),
                },
                // 已经登记过（例如删掉重装）：照现在的记下来，不改
                Some(s @ (State::On | State::NeedsApproval)) => record_login_item(s),
                // 不是 App、还不在"应用程序"文件夹里：放进去之后第一次运行时再做
                Some(State::NotInstalled) | None => {}
            }
        }
        hub.send_modify(|st| st.login_item = state);
    });
}

#[cfg(not(feature = "profile-agent"))]
/// macOS：菜单里的"卸载 Rete…"。确认之后停掉被控端和控制端、配置文件不再写入，再按顺序清理（见 [`uninstall`]），
/// 最后告诉用户结果并退出
#[cfg(all(target_os = "macos", not(feature = "profile-controller")))]
fn uninstall_app(app: &AppHandle) {
    let Some(mtm) = objc2::MainThreadMarker::new() else {
        return;
    };
    if !uninstall::confirm(mtm) {
        return;
    }
    info!("uninstalling");
    EXITING.store(true, Ordering::Release);
    let state = app.state::<AppState>();
    {
        // 正在控制本机的连接断开，控制台的会话也断开
        let mut sv = state.services.lock().unwrap();
        sv.host = None;
        sv.controller = None;
    }
    if let Some(w) = app.get_webview_window(CONSOLE) {
        let _ = w.destroy();
    }
    // 还没完全停下的被控端不能再把配置文件写回去，删掉也不再重新生成
    config::freeze();
    // 菜单栏图标要在删偏好设置之前拿掉（见 tray::remove）
    tray::remove(app);
    let plan = uninstall::Plan {
        bundle: login_item::bundle(),
        bundle_id: config::BUNDLE_ID.into(),
        exe_name: std::env::current_exe()
            .ok()
            .and_then(|p| Some(p.file_name()?.to_string_lossy().into_owned()))
            .unwrap_or_else(|| "rete".into()),
        config_dir: config::path().and_then(|p| Some(p.parent()?.to_path_buf())),
    };
    let problems = uninstall::run(&plan);
    uninstall::done(mtm, &problems);
    app.exit(0);
}

#[cfg(not(feature = "profile-agent"))]
/// macOS：把登录时自动启动的状态记进 config.toml（只是记录，以系统设置为准）
#[cfg(target_os = "macos")]
fn record_login_item(s: login_item::State) {
    let on = match s {
        login_item::State::On => true,
        login_item::State::Off | login_item::State::NeedsApproval => false,
        login_item::State::NotInstalled => return,
    };
    if let Err(e) = config::save_autostart(on) {
        warn!("can't save the open at login setting: {e:#}");
    }
}

#[cfg(not(feature = "profile-agent"))]
fn init_logging() {
    let filter = crate::env_compat::var("LOG")
        .ok()
        .and_then(|value| tracing_subscriber::EnvFilter::try_new(value).ok())
        .unwrap_or_else(|| tracing_subscriber::EnvFilter::new("info,quinn=warn,quinn_proto=warn"));
    // 只输出到 stderr，绝不写日志文件
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .try_init();
}

#[cfg(not(feature = "profile-agent"))]
/// Linux：收到 SIGTERM（注销/关机）、SIGINT（终端里按 Ctrl+C）、SIGHUP 时正常退出，照样清理临时目录。
///
/// 信号处理函数里只做一件事：往管道里写一个字节（异步信号安全），由单独的线程读到后通知事件循环退出。
#[cfg(target_os = "linux")]
fn exit_on_signals(app: AppHandle) {
    use std::sync::atomic::{AtomicI32, Ordering};
    static PIPE: AtomicI32 = AtomicI32::new(-1);

    extern "C" fn on_signal(_: libc::c_int) {
        let fd = PIPE.load(Ordering::Relaxed);
        if fd >= 0 {
            unsafe { libc::write(fd, [1u8].as_ptr().cast(), 1) };
        }
    }

    let mut fds = [0; 2];
    if unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) } != 0 {
        return;
    }
    PIPE.store(fds[1], Ordering::Relaxed);
    unsafe {
        let mut sa: libc::sigaction = std::mem::zeroed();
        sa.sa_sigaction = on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t;
        sa.sa_flags = libc::SA_RESTART;
        libc::sigemptyset(&mut sa.sa_mask);
        for sig in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            libc::sigaction(sig, &sa, std::ptr::null_mut());
        }
    }
    std::thread::spawn(move || {
        let mut b = [0u8; 1];
        loop {
            match unsafe { libc::read(fds[0], b.as_mut_ptr().cast(), 1) } {
                1 => break,
                -1 if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted => {
                    continue;
                }
                _ => return,
            }
        }
        info!("received an exit signal");
        app.exit(0);
    });
}

#[cfg(not(feature = "profile-agent"))]
pub(crate) fn enable_dpi_awareness() {
    #[cfg(windows)]
    unsafe {
        use windows::Win32::UI::HiDpi::{
            DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext,
        };
        // 清单中已声明；这里再设置一次以防万一（已设置时会返回错误，忽略即可）
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
}

#[cfg(not(feature = "profile-agent"))]
#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(all(
        any(feature = "vault-one-password", feature = "vault-bitwarden"),
        target_os = "macos",
        any(feature = "profile-full", feature = "profile-controller")
    ))]
    #[test]
    fn vault_settings_request_validation_is_strict() {
        use serde_json::json;

        let server = "relay.example:4433";
        assert!(vault_test_request_valid(
            &json!({ "action": "test", "server": server, "code": "123456" })
        ));
        assert!(vault_test_request_valid(&json!({
            "action": "test",
            "server": "x".repeat(MAX_VAULT_SERVER_BYTES),
            "code": "999999"
        })));
        for invalid in [
            json!({ "action": "test", "server": server, "code": "123456", "extra": true }),
            json!({ "action": "test", "server": server }),
            json!({ "action": "test", "code": "123456" }),
            json!({ "action": "test", "server": 123, "code": "123456" }),
            json!({ "action": "test", "server": server, "code": 123456 }),
            json!({
                "action": "test",
                "server": "x".repeat(MAX_VAULT_SERVER_BYTES + 1),
                "code": "123456"
            }),
            json!({ "action": "test", "server": server, "code": "012345" }),
            json!({ "action": "test", "server": server, "code": "000000" }),
            json!({ "action": "test", "server": server, "code": "12345" }),
            json!({ "action": "test", "server": server, "code": "1234567" }),
            json!({ "action": "test", "server": server, "code": "12345a" }),
            json!({ "action": "test", "server": server, "code": " 12345" }),
            json!({ "action": "test", "server": server, "code": "١٢٣٤٥٦" }),
            json!({ "action": "select", "server": server, "code": "123456" }),
            json!(null),
        ] {
            assert!(!vault_test_request_valid(&invalid), "{invalid}");
        }

        assert!(vault_action_only_request_valid(
            &json!({ "action": "status" }),
            "status"
        ));
        assert!(vault_action_only_request_valid(
            &json!({ "action": "cancel" }),
            "cancel"
        ));
        for (invalid, action) in [
            (json!({ "action": "status", "extra": 1 }), "status"),
            (json!({ "action": "cancel", "code": "123456" }), "cancel"),
            (json!({ "action": "status", "server": server }), "status"),
            (json!({ "action": "status" }), "cancel"),
            (json!({ "action": "select" }), "select"),
            (json!(["status"]), "status"),
        ] {
            assert!(!vault_action_only_request_valid(&invalid, action), "{invalid}");
        }
    }

    #[test]
    fn open_permission_deserializes_only_known_panes() {
        let parse = |pane| {
            serde_json::from_value::<Action>(
                serde_json::json!({ "cmd": "openPermission", "pane": pane }),
            )
        };
        assert!(matches!(
            parse("screen"),
            Ok(Action::OpenPermission {
                pane: PermissionPane::Screen
            })
        ));
        assert!(matches!(
            parse("input"),
            Ok(Action::OpenPermission {
                pane: PermissionPane::Input
            })
        ));
        #[cfg(all(
            target_os = "macos",
            feature = "profile-full",
            not(feature = "profile-controller")
        ))]
        {
            assert!(matches!(
                parse("reviewScreen"),
                Ok(Action::OpenPermission {
                    pane: PermissionPane::ReviewScreen
                })
            ));
            assert!(matches!(
                parse("reviewInput"),
                Ok(Action::OpenPermission {
                    pane: PermissionPane::ReviewInput
                })
            ));
        }
        #[cfg(not(all(
            target_os = "macos",
            feature = "profile-full",
            not(feature = "profile-controller")
        )))]
        for pane in ["reviewScreen", "reviewInput"] {
            assert!(parse(pane).is_err());
        }
        assert!(parse("unknown").is_err());
        for payload in [
            serde_json::json!({ "cmd": "openPermission" }),
            serde_json::json!({ "cmd": "reviewPermission", "pane": "screen" }),
            serde_json::json!({ "cmd": "unknown", "pane": "screen" }),
        ] {
            assert!(serde_json::from_value::<Action>(payload).is_err());
        }
    }

    #[cfg(all(
        target_os = "macos",
        feature = "profile-full",
        not(any(feature = "profile-agent", feature = "profile-controller"))
    ))]
    #[test]
    fn review_permission_requires_console_and_running_host() {
        assert!(authorize_permission_review(CONSOLE, true).is_ok());
        for (label, hosting) in [(CONSOLE, false), ("viewer", true), ("viewer", false)] {
            assert!(matches!(
                authorize_permission_review(label, hosting),
                Err(Problem::NoSession)
            ));
        }
    }

    #[test]
    fn tray_does_not_parse_permission_review_payloads() {
        let hub = status::new_hub();
        for id in [
            "reviewScreen",
            "reviewInput",
            r#"{"cmd":"openPermission","pane":"reviewScreen"}"#,
            r#"{"cmd":"openPermission","pane":"reviewInput"}"#,
        ] {
            assert!(tray::toggle_action(&hub.borrow(), id).is_none());
        }
    }

    #[test]
    fn host_state_explicit_permission_check_has_its_own_json_shape() {
        let response = host_state_response(
            Some(true),
            Some(false),
            CONSOLE,
            || panic!("permission check must not read the host view"),
            || Some(MacPermissionCheck::new(true, false, false)),
            || panic!("permission check must not sample Windows readiness"),
        );
        assert_eq!(
            serde_json::to_value(response).unwrap(),
            serde_json::json!({ "screen": true, "input": false })
        );

        let unsupported = host_state_response(
            Some(true),
            None,
            CONSOLE,
            || panic!("unsupported permission check must not read the host view"),
            || None,
            || panic!("permission check must not sample Windows readiness"),
        );
        let other_window = host_state_response(
            Some(true),
            Some(false),
            "viewer",
            || panic!("non-main window must not receive the host view for a permission check"),
            || panic!("non-main window must not check permissions"),
            || panic!("permission check must not sample Windows readiness"),
        );
        assert_eq!(
            serde_json::to_value(unsupported).unwrap(),
            serde_json::Value::Null
        );
        assert_eq!(
            serde_json::to_value(other_window).unwrap(),
            serde_json::Value::Null
        );
    }

    #[cfg(all(
        debug_assertions,
        feature = "m1-fixture-intake",
        not(any(feature = "profile-agent", feature = "profile-controller"))
    ))]
    #[test]
    fn fixture_m1_intake_commands_require_an_in_process_host() {
        let state = AppState {
            hub: status::new_hub(),
            services: Mutex::new(Services::default()),
            console_opening: AtomicBool::new(false),
            console_size: Default::default(),
            webview_dirs: Mutex::new(Vec::new()),
            service_mode: false,
            console: Default::default(),
            updater: Default::default(),
            theme: Mutex::new(theme::Theme::default()),
            play_remote_sound: AtomicBool::new(false),
        };
        assert!(
            in_process_m1_gate(&state).is_err(),
            "fixture intake commands must fail closed without an in-process host"
        );
    }

    #[test]
    fn app_info_json_includes_attribution_and_identifiers() {
        let info = base_app_info(
            "0.5.7",
            "relay.example:4433".to_owned(),
            true,
            "desktop".to_owned(),
            Lang::En,
            Some("/tmp/config.toml".to_owned()),
            entitlement::EntitlementStatus::absent_default(),
            None,
        );
        let value = serde_json::to_value(info).unwrap();
        assert_eq!(value["version"], "0.5.7");
        assert_eq!(value["productName"], "Rete");
        assert_eq!(value["manufacturer"], "sqlpxc");
        assert_eq!(value["mitCopyright"], "Copyright (c) 2026 sqlpxc");
        assert!(
            value["mitLicenseNotice"]
                .as_str()
                .unwrap()
                .contains("Permission is hereby granted")
        );
        assert_eq!(value["bundleId"], "app.rete.client");
        assert_eq!(value["applicationId"], "app.rete.android");
        assert_eq!(value["dataPath"], "rete");
        assert_eq!(value["serviceIdentifier"], "Rete");
        assert_eq!(value["virtualDeviceIdentifier"], "rete-virtual-display");
        assert!(value["brandId"].is_null());
        assert!(value["defaultServer"].is_null());
        assert_eq!(value["entitlement"]["state"], "absent");
        assert_eq!(value["entitlement"]["theme"], "default");
        assert_eq!(
            value["entitlement"]["fallbackReason"],
            "entitlement_required"
        );
        assert_eq!(value["entitlement"]["absentReason"], "no_token");
        assert_eq!(value["entitlement"]["defaultTheme"], true);
        assert_eq!(value["entitlement"]["cutsSession"], false);
        assert_eq!(value["entitlement"]["cutsConnection"], false);
        assert_eq!(value["entitlement"]["cutsOtherModules"], false);
        // Existing consumers keep their fields.
        assert_eq!(value["server"], "relay.example:4433");
        assert_eq!(value["pinned"], true);
        assert_eq!(value["hostname"], "desktop");
        assert_eq!(value["lang"], "en");
        assert_eq!(value["configPath"], "/tmp/config.toml");
    }

    #[test]
    fn white_label_app_info_payload_uses_brand_values_and_keeps_attribution() {
        let data = build_info::WhiteLabelData {
            brand_id: "acme",
            profile: "full",
            product_name: "Acme Remote",
            icon_asset: "assets/brand/acme-icon.png",
            logo_asset: Some("assets/brand/acme-logo.png"),
            bundle_id: "com.acme.remote",
            application_id: "com.acme.remote.android",
            data_path: "acme_remote",
            service_identifier: "Acme_Remote_Service",
            virtual_device_identifier: "acme_remote_display",
            update_channel: "stable-acme-full",
            update_asset_name: "Acme_Remote_{version}_{profile}_{brand}_{target}",
            update_signing_key_id: "1234567890abcdef1234567890abcdef",
            default_server: "relay.acme.example:4433",
        };
        let info = app_info_with(
            build_info::app_info_for("0.5.7", Some(&data)),
            "relay.acme.example:4433".to_owned(),
            false,
            "desktop".to_owned(),
            Lang::En,
            None,
            entitlement::EntitlementStatus::absent_default(),
            None,
        );
        let value = serde_json::to_value(info).unwrap();
        assert_eq!(value["productName"], "Acme Remote");
        assert_eq!(value["manufacturer"], "sqlpxc");
        assert_eq!(value["mitCopyright"], "Copyright (c) 2026 sqlpxc");
        assert!(
            value["mitLicenseNotice"]
                .as_str()
                .unwrap()
                .contains("Permission is hereby granted")
        );
        assert_eq!(value["bundleId"], "com.acme.remote");
        assert_eq!(value["applicationId"], "com.acme.remote.android");
        assert_eq!(value["dataPath"], "acme_remote");
        assert_eq!(value["serviceIdentifier"], "Acme_Remote_Service");
        assert_eq!(value["virtualDeviceIdentifier"], "acme_remote_display");
        assert_eq!(value["brandId"], "acme");
        assert_eq!(value["defaultServer"], "relay.acme.example:4433");
        assert_eq!(value["server"], "relay.acme.example:4433");
    }
}

#[cfg(feature = "profile-agent")]
pub fn run() {
    agent_entry::run();
}
