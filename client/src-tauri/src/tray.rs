//! Tray controls and host status.

#[cfg(all(test, not(windows)))]
#[path = "winsvc/reporter.rs"]
mod reporter;
use std::sync::OnceLock;

use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Wry};

use crate::Action;
use crate::i18n::{self, Lang};
use crate::status::{AppStatus, AwdlView};
use crate::update::{UpdateProblem, UpdateState, UpdateStatus};
use rete_link::ServerState;

const TRAY_ID: &str = "rete";
static ICON_PNG: &[u8] = include_bytes!("../icons/tray.png");

macro_rules! tray_text {
    ($lang:expr, $en:literal, $ko:literal) => {
        match $lang {
            Lang::Ko => format!($ko),
            _ => format!($en),
        }
    };
}

fn icon_online() -> Image<'static> {
    static IMG: OnceLock<Image<'static>> = OnceLock::new();
    IMG.get_or_init(|| Image::from_bytes(ICON_PNG).expect("tray icon").to_owned())
        .clone()
}

/// 未连接时使用灰色图标（运行时由彩色图标去色生成，不需要额外资源文件）。
fn icon_offline() -> Image<'static> {
    static IMG: OnceLock<Image<'static>> = OnceLock::new();
    IMG.get_or_init(|| {
        let src = icon_online();
        let mut rgba = src.rgba().to_vec();
        for px in rgba.as_chunks_mut::<4>().0 {
            let l = (px[0] as u32 * 30 + px[1] as u32 * 59 + px[2] as u32 * 11) / 100;
            let l = (l * 3 / 4 + 40).min(255) as u8;
            px[0] = l;
            px[1] = l;
            px[2] = l;
            px[3] = (px[3] as u32 * 85 / 100) as u8;
        }
        Image::new_owned(rgba, src.width(), src.height())
    })
    .clone()
}

/// 能否显示托盘图标。
///
/// Linux 的托盘图标依赖 AppIndicator 库（运行时动态加载），没有安装时 tray-icon 会直接 panic
/// （发布版 panic 即退出），所以先检查一下：没有的话不显示托盘，被控端照常工作，控制码写在日志里。
pub fn available() -> bool {
    #[cfg(target_os = "linux")]
    {
        let names = [
            c"libayatana-appindicator3.so.1",
            c"libappindicator3.so.1",
            c"libayatana-appindicator3.so",
            c"libappindicator3.so",
        ];
        let found = names.iter().any(|n| unsafe {
            let h = libc::dlopen(n.as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL);
            if !h.is_null() {
                libc::dlclose(h);
            }
            !h.is_null()
        });
        if !found {
            tracing::warn!(
                "AppIndicator library not found, can't show the tray icon (install libayatana-appindicator3-1); the control code is logged below"
            );
        }
        found
    }
    #[cfg(not(target_os = "linux"))]
    true
}

pub fn create(app: &AppHandle) -> tauri::Result<TrayIcon> {
    let st = AppStatus::default();
    let builder = TrayIconBuilder::with_id(TRAY_ID);
    // Linux 的 AppIndicator 只接受图标文件：放到单独的临时目录里，退出时整个删掉
    #[cfg(target_os = "linux")]
    let builder = builder.temp_dir_path(crate::ephemeral::process_dir().join("tray"));
    let tray = builder
        .icon(icon_offline())
        .tooltip(crate::build_info::PRODUCT_NAME)
        .menu(&build_menu(app, &st, i18n::current())?)
        // macOS 的菜单栏图标点一下就是菜单（菜单里有"打开 Rete"）；Windows / Linux 左键单击打开主窗口，右键是菜单
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, event| crate::on_menu(app, event.id().as_ref()))
        .on_tray_icon_event(|tray, event| {
            if cfg!(target_os = "macos") {
                return;
            }
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                crate::open_console(tray.app_handle());
            }
        })
        .build(app)?;
    #[cfg(all(windows, not(feature = "profile-controller"), not(feature = "profile-agent")))]
    crate::winsvc::reporter::tray_created(app);
    Ok(tray)
}

/// 拿掉托盘图标（在主线程上调用）：
/// * macOS 卸载时：AppKit 移除图标时会改写 App 自己的偏好设置（清掉图标的位置等），要在删偏好设置之前做，
///   删完之后再移除会留下一个空的偏好设置文件（见 `uninstall::remove_preferences`）；
/// * Windows 仅为当前用户安装的那一份让开时：被控端已经停了，菜单里的控制码、连接状态都不对了
#[cfg(any(target_os = "macos", windows))]
pub fn remove(app: &AppHandle) {
    let tray = app.remove_tray_by_id(TRAY_ID);
    #[cfg(all(windows, not(feature = "profile-controller"), not(feature = "profile-agent")))]
    if tray.is_some() {
        crate::winsvc::reporter::stop();
    }
    drop(tray);
}

/// 菜单栏程序没有前台窗口，把选目录面板、提示和卸载确认带到用户面前。
#[cfg(target_os = "macos")]
pub fn front_panel(mtm: objc2::MainThreadMarker, window: &objc2_app_kit::NSWindow) {
    #[allow(deprecated)]
    objc2_app_kit::NSApplication::sharedApplication(mtm).activateIgnoringOtherApps(true);
    window.setLevel(objc2_app_kit::NSModalPanelWindowLevel);
}

fn label(app: &AppHandle, text: impl AsRef<str>) -> tauri::Result<MenuItem<Wry>> {
    MenuItem::new(app, text, false, None::<&str>)
}

fn item(app: &AppHandle, id: &str, text: String) -> tauri::Result<MenuItem<Wry>> {
    MenuItem::with_id(app, id, text, true, None::<&str>)
}

/// Windows 安装版：没连上服务里的被控端时，被控端的状态没有意义
fn host_known(st: &AppStatus) -> bool {
    st.service.is_none_or(|s| s.connected)
}

/// 菜单第一行：控制码，或者现在为什么没有
fn headline(st: &AppStatus, lang: Lang) -> String {
    if !host_known(st) {
        return match st.service {
            Some(s) if !s.running => tray_text!(
                lang,
                "Host service isn't running",
                "호스트 서비스가 실행 중이 아닙니다"
            ),
            Some(s) if s.elsewhere => tray_text!(
                lang,
                "The host runs for the other user at the screen",
                "현재 화면을 사용 중인 다른 사용자의 호스트가 실행 중입니다"
            ),
            _ => tray_text!(lang, "Host service is starting…", "호스트 서비스 시작 중…"),
        };
    }
    match (&st.host.server, st.host.code) {
        (ServerState::Connected, Some(code)) => {
            let code = rete_proto::format_code(code);
            tray_text!(lang, "Control code  {code}", "제어 코드  {code}")
        }
        (ServerState::Connected, None) | (ServerState::Connecting, _) => {
            tray_text!(lang, "Connecting to the server…", "서버에 연결 중…")
        }
        (ServerState::Disconnected { .. }, _) => {
            tray_text!(lang, "Not connected to the server", "서버에 연결되지 않음")
        }
    }
}

/// 有要用户处理的事：菜单里提示，点一下打开主窗口（主窗口的主页上说明了怎么办）
fn attention_label(st: &AppStatus, lang: Lang) -> Option<String> {
    if st.service.is_some_and(|s| !s.connected && !s.running) {
        return Some(tray_text!(
            lang,
            "⚠ Host service is stopped. Open Rete",
            "⚠ 호스트 서비스가 중지되었습니다. Rete 열기"
        ));
    }
    if let Some(missing) = st.missing_permissions {
        return Some(match (missing.screen, missing.input) {
            (true, true) => tray_text!(
                lang,
                "⚠ Screen recording and input permissions are missing. Open Rete",
                "⚠ 화면 기록 및 입력 권한이 필요합니다. Rete 열기"
            ),
            (true, false) => tray_text!(
                lang,
                "⚠ Screen recording permission is missing. Open Rete",
                "⚠ 화면 기록 권한이 필요합니다. Rete 열기"
            ),
            (false, true) => tray_text!(
                lang,
                "⚠ Input permission is missing. Open Rete",
                "⚠ 입력 권한이 필요합니다. Rete 열기"
            ),
            (false, false) => tray_text!(
                lang,
                "⚠ Something needs your attention, open Rete",
                "⚠ 확인이 필요합니다. Rete 열기"
            ),
        });
    }
    (host_known(st) && st.host.pairing_locked).then(|| {
        tray_text!(
            lang,
            "⚠ Pairing is paused. Open Rete",
            "⚠ 페어링이 일시 중지되었습니다. Rete 열기"
        )
    })
}

fn build_menu(app: &AppHandle, st: &AppStatus, lang: Lang) -> tauri::Result<Menu<Wry>> {
    let menu = Menu::new(app)?;
    menu.append(&label(app, headline(st, lang))?)?;
    let controllers = if host_known(st) {
        st.host.controllers.len()
    } else {
        0
    };
    if controllers > 0 {
        menu.append(&label(app, format!("● {}", controlled_by(st, lang)))?)?;
    }
    menu.append(&PredefinedMenuItem::separator(app)?)?;

    if let Some(text) = attention_label(st, lang) {
        menu.append(&item(app, "attention", text)?)?;
    }
    menu.append(&item(
        app,
        "open",
        tray_text!(lang, "Open Rete", "Rete 열기"),
    )?)?;
    if host_known(st) && st.host.server == ServerState::Connected && st.host.code.is_some() {
        menu.append(&item(
            app,
            "copy_code",
            tray_text!(lang, "Copy control code", "제어 코드 복사"),
        )?)?;
    }
    if controllers > 0 {
        menu.append(&item(
            app,
            "kick_all",
            tray_text!(
                lang,
                "Disconnect all controllers",
                "모든 제어 기기 연결 해제"
            ),
        )?)?;
    }
    // macOS：对方复制了文件、本机要粘贴时选个地方存（见 clipfiles::macos）。只在有文件可接收、正在接收时出现
    #[cfg(target_os = "macos")]
    {
        let (id, title, enabled) = crate::clipfiles::macos::menu_item();
        if enabled {
            let title = match (lang, id) {
                (Lang::Ko, "cancel_receive") => "파일 전송 취소",
                (Lang::Ko, "receive_files") => "파일 받을 위치 선택…",
                _ => &title,
            };
            menu.append(&MenuItem::with_id(app, id, title, true, None::<&str>)?)?;
        }
    }
    update_item(app, &menu, &st.update, lang)?;
    settings_items(app, &menu, st, lang)?;

    menu.append(&PredefinedMenuItem::separator(app)?)?;
    #[cfg(target_os = "macos")]
    if crate::status::can_uninstall() {
        menu.append(&item(
            app,
            "uninstall",
            tray_text!(lang, "Uninstall Rete…", "Rete 제거…"),
        )?)?;
    }
    menu.append(&item(
        app,
        "quit",
        tray_text!(lang, "Quit Rete", "Rete 종료"),
    )?)?;
    Ok(menu)
}

/// 菜单显示和点击都以已生效的设置为准。没有 action 的项暂时不能切换。
struct Toggle {
    id: &'static str,
    text: String,
    checked: bool,
    action: Option<Action>,
}

fn toggles(st: &AppStatus, awdl: Option<&AwdlView>, lang: Lang) -> Vec<Toggle> {
    let mut items = Vec::new();
    if host_known(st)
        && let Some(on) = st.host.lock_on_end
    {
        items.push(Toggle {
            id: "lock_on_end",
            text: tray_text!(
                lang,
                "Lock the screen when remote control ends",
                "원격 제어가 끝나면 화면 잠금"
            ),
            checked: on,
            action: Some(Action::SetLockOnEnd { on: !on }),
        });
    }
    #[cfg(target_os = "macos")]
    if let Some(on) = st.host.prevent_sleep {
        items.push(Toggle {
            id: "prevent_sleep",
            text: tray_text!(lang, "Prevent automatic sleeping", "자동 잠자기 방지"),
            checked: on,
            action: Some(Action::SetPreventSleep { on: !on }),
        });
    }
    // 暂停隔空投送也适用于本机控制别人，不依赖被控端的状态。
    if let Some(v) = awdl {
        items.push(Toggle {
            id: "pause_awdl",
            text: tray_text!(
                lang,
                "Pause AirDrop during remote control",
                "원격 제어 중 AirDrop 일시 중지"
            ),
            checked: v.on,
            action: (!v.busy).then_some(Action::SetPauseAwdl { on: !v.on }),
        });
    }
    items
}

pub(super) fn toggle_action(st: &AppStatus, id: &str) -> Option<Action> {
    toggles(st, crate::status::awdl().as_ref(), i18n::current())
        .into_iter()
        .find(|t| t.id == id)?
        .action
}

fn settings_items(
    app: &AppHandle,
    menu: &Menu<Wry>,
    st: &AppStatus,
    lang: Lang,
) -> tauri::Result<()> {
    let awdl = crate::status::awdl();
    let items = toggles(st, awdl.as_ref(), lang);
    if items.is_empty() {
        return Ok(());
    }
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    for t in items {
        menu.append(&CheckMenuItem::with_id(
            app,
            t.id,
            t.text,
            t.action.is_some(),
            t.checked,
            None::<&str>,
        )?)?;
    }
    if let Some(v) = awdl {
        if v.busy {
            menu.append(&label(
                app,
                tray_text!(lang, "Installing the helper…", "도우미 설치 중…"),
            )?)?;
        } else if v.problem.is_some() {
            menu.append(&item(
                app,
                "repair_awdl",
                tray_text!(
                    lang,
                    "⚠ Reinstall the helper that pauses AirDrop…",
                    "⚠ AirDrop 일시 중지 도우미 다시 설치…"
                ),
            )?)?;
        } else if v.paused {
            menu.append(&label(
                app,
                tray_text!(lang, "AirDrop is paused", "AirDrop이 일시 중지됨"),
            )?)?;
        }
    }
    Ok(())
}

/// 自动更新（见 [`crate::update`]）：找到了新版本、正在下载 / 安装、没能更新时有一项，点一下更新（重试）。
/// 更新的设置在主窗口里
fn update_item(
    app: &AppHandle,
    menu: &Menu<Wry>,
    u: &UpdateStatus,
    lang: Lang,
) -> tauri::Result<()> {
    if !u.enabled {
        return Ok(());
    }
    match &u.state {
        UpdateState::Available { release } => {
            let v = &release.version;
            let text = if u.can_install {
                tray_text!(lang, "⬆ Update to v{v}", "⬆ v{v}(으)로 업데이트")
            } else {
                tray_text!(
                    lang,
                    "⬆ v{v} is available (open the download page)",
                    "⬆ v{v} 사용 가능 (다운로드 페이지 열기)"
                )
            };
            menu.append(&item(app, "update_install", text)?)?;
        }
        UpdateState::Downloading {
            release,
            received,
            total,
        } => {
            let v = &release.version;
            let pct = (received * 100).checked_div(*total).unwrap_or(0).min(100);
            menu.append(&label(
                app,
                tray_text!(lang, "Downloading v{v}… {pct}%", "v{v} 다운로드 중… {pct}%"),
            )?)?;
        }
        UpdateState::Installing { release } => {
            let v = &release.version;
            menu.append(&label(
                app,
                tray_text!(lang, "Installing v{v}…", "v{v} 설치 중…"),
            )?)?;
        }
        UpdateState::Failed {
            problem,
            release: Some(release),
        } => {
            let v = &release.version;
            // 自己换不了（没有权限、不是用安装包装的）：点了是打开下载页面（见 Updater::install）
            let text = if !u.can_install || *problem == UpdateProblem::NoPermission {
                tray_text!(
                    lang,
                    "⚠ Couldn't update to v{v} (open the download page)",
                    "⚠ v{v} 업데이트 실패 (다운로드 페이지 열기)"
                )
            } else {
                tray_text!(
                    lang,
                    "⚠ Couldn't update to v{v} (retry)",
                    "⚠ v{v} 업데이트 실패 (다시 시도)"
                )
            };
            menu.append(&item(app, "update_install", text)?)?;
        }
        _ => {}
    }
    Ok(())
}

fn controlled_by(st: &AppStatus, lang: Lang) -> String {
    let n = st.host.controllers.len();
    if st.host.controllers.iter().all(|c| c.view_only) {
        return match n {
            1 => tray_text!(
                lang,
                "1 device is viewing this screen",
                "기기 1대가 이 화면을 보는 중"
            ),
            _ => tray_text!(
                lang,
                "{n} devices are viewing this screen",
                "기기 {n}대가 이 화면을 보는 중"
            ),
        };
    }
    match n {
        1 => tray_text!(
            lang,
            "Being controlled by 1 controller",
            "기기 1대에서 원격 제어 중"
        ),
        _ => tray_text!(
            lang,
            "Being controlled by {n} controllers",
            "기기 {n}대에서 원격 제어 중"
        ),
    }
}

pub fn refresh(app: &AppHandle, st: &AppStatus) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    let lang = i18n::current();
    if let Ok(menu) = build_menu(app, st, lang) {
        let _ = tray.set_menu(Some(menu));
    }
    let online = host_known(st) && st.host.server == ServerState::Connected;
    let _ = tray.set_icon(Some(if online {
        icon_online()
    } else {
        icon_offline()
    }));
    let controllers = st.host.controllers.len();
    let mut tip = format!(
        "{} · {}",
        crate::build_info::PRODUCT_NAME,
        headline(st, lang)
    );
    if host_known(st) && controllers > 0 {
        tip = format!("{tip}\n{}", controlled_by(st, lang));
    }
    // 找到了新版本：鼠标停在图标上就看得到
    if let UpdateState::Available { release } = &st.update.state
        && st.update.enabled
    {
        let v = &release.version;
        tip = format!(
            "{tip}\n{}",
            tray_text!(lang, "Update available: v{v}", "업데이트 가능: v{v}")
        );
    }
    let _ = tray.set_tooltip(Some(tip));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn permissions_only_come_from_the_watcher() {
        use crate::host::macos::Permissions as Granted;
        use crate::status::Permissions;

        // 初次建菜单时还没发起录屏请求，不该自行探测辅助功能。
        let mut st = AppStatus::default();
        assert!(attention_label(&st, Lang::En).is_none());
        for (screen, input) in [(false, false), (false, true), (true, false), (true, true)] {
            st.missing_permissions = Permissions::missing(Granted { screen, input });
            assert_eq!(attention_label(&st, Lang::En).is_some(), !screen || !input);
            if let Some(missing) = st.missing_permissions {
                assert_eq!((missing.screen, missing.input), (!screen, !input));
            }
        }
    }

    #[test]
    fn stopped_service_takes_priority_and_disconnection_hides_stale_pairing() {
        let mut st = AppStatus::default();
        st.host.pairing_locked = true;
        st.service = Some(crate::status::ServiceStatus {
            connected: false,
            running: false,
            elsewhere: false,
            autostart: true,
        });
        st.missing_permissions = Some(crate::status::Permissions {
            screen: true,
            input: true,
        });
        assert_eq!(
            attention_label(&st, Lang::En).as_deref(),
            Some("⚠ Host service is stopped. Open Rete")
        );
        assert_eq!(
            attention_label(&st, Lang::Ko).as_deref(),
            Some("⚠ 호스트 서비스가 중지되었습니다. Rete 열기")
        );

        st.missing_permissions = None;
        st.service.as_mut().unwrap().running = true;
        assert_eq!(attention_label(&st, Lang::En), None);
        assert_eq!(attention_label(&st, Lang::Ko), None);

        st.service.as_mut().unwrap().connected = true;
        assert_eq!(
            attention_label(&st, Lang::En).as_deref(),
            Some("⚠ Pairing is paused. Open Rete")
        );
        assert_eq!(
            attention_label(&st, Lang::Ko).as_deref(),
            Some("⚠ 페어링이 일시 중지되었습니다. Rete 열기")
        );
    }

    #[test]
    fn missing_permission_labels_take_priority_over_paused_pairing() {
        let mut st = AppStatus::default();
        st.host.pairing_locked = true;
        for (screen, input, en, ko) in [
            (
                true,
                true,
                "⚠ Screen recording and input permissions are missing. Open Rete",
                "⚠ 화면 기록 및 입력 권한이 필요합니다. Rete 열기",
            ),
            (
                true,
                false,
                "⚠ Screen recording permission is missing. Open Rete",
                "⚠ 화면 기록 권한이 필요합니다. Rete 열기",
            ),
            (
                false,
                true,
                "⚠ Input permission is missing. Open Rete",
                "⚠ 입력 권한이 필요합니다. Rete 열기",
            ),
        ] {
            st.missing_permissions = Some(crate::status::Permissions { screen, input });
            assert_eq!(attention_label(&st, Lang::En).as_deref(), Some(en));
            assert_eq!(attention_label(&st, Lang::Ko).as_deref(), Some(ko));
        }
    }

    #[test]
    fn headline_localizes_status_and_preserves_formatted_code() {
        let mut st = AppStatus::default();
        st.host.server = ServerState::Connecting;
        assert_eq!(headline(&st, Lang::En), "Connecting to the server…");
        assert_eq!(headline(&st, Lang::Ko), "서버에 연결 중…");

        st.host.server = ServerState::Connected;
        st.host.code = Some(12345);
        assert_eq!(headline(&st, Lang::En), "Control code  012 345");
        assert_eq!(headline(&st, Lang::Ko), "제어 코드  012 345");
    }

    #[test]
    fn lock_toggle_localizes_label_without_changing_action() {
        let mut st = AppStatus::default();
        st.host.lock_on_end = Some(true);

        for (lang, text) in [
            (Lang::En, "Lock the screen when remote control ends"),
            (Lang::Ko, "원격 제어가 끝나면 화면 잠금"),
        ] {
            let items = toggles(&st, None, lang);
            assert_eq!(items[0].id, "lock_on_end");
            assert_eq!(items[0].text, text);
            assert!(items[0].checked);
            assert!(matches!(
                items[0].action,
                Some(Action::SetLockOnEnd { on: false })
            ));
        }
    }

    #[test]
    fn lock_toggle_tracks_the_host_not_the_relay() {
        let mut st = AppStatus::default();
        assert!(toggles(&st, None, Lang::En).is_empty());
        for checked in [false, true] {
            st.host.lock_on_end = Some(checked);
            let items = toggles(&st, None, Lang::En);
            assert_eq!(items[0].checked, checked);
            assert!(matches!(
                toggle_action(&st, items[0].id),
                Some(Action::SetLockOnEnd { on }) if on != checked
            ));
        }
        // 没连上 Windows 服务时，即使还保留着上次的状态也不能切换。
        st.service = Some(crate::status::ServiceStatus {
            connected: false,
            running: true,
            elsewhere: false,
            autostart: true,
        });
        assert!(toggles(&st, None, Lang::En).is_empty());
        assert!(toggle_action(&st, "lock_on_end").is_none());
    }

    #[test]
    fn prevent_sleep_is_mac_only() {
        let mut st = AppStatus::default();
        st.host.prevent_sleep = Some(true);
        let items = toggles(&st, None, Lang::En);
        if cfg!(target_os = "macos") {
            assert!(items[0].checked);
            assert!(matches!(
                items[0].action,
                Some(Action::SetPreventSleep { on: false })
            ));
        } else {
            assert!(items.is_empty());
        }
    }

    #[test]
    fn airdrop_toggle_reflects_preference_even_when_idle() {
        let st = AppStatus::default();
        let mut v = AwdlView {
            on: true,
            busy: false,
            paused: false,
            problem: None,
        };
        let items = toggles(&st, Some(&v), Lang::En);
        assert!(items[0].checked);
        assert!(matches!(
            items[0].action,
            Some(Action::SetPauseAwdl { on: false })
        ));
        v.busy = true;
        assert!(toggles(&st, Some(&v), Lang::En)[0].action.is_none());
    }
}
