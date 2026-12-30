//! VMware Workstation 的控制台可能把 Unicode 包里的 UTF-16 码元当成按键（#340）。
//! 只在控制台有键盘焦点时改发扫描码。不要按进程名切换：VMware 自己的输入框仍然需要 Unicode。

use windows::Win32::Foundation::HWND;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, GetKeyboardLayout, HKL, INPUT, KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE,
    KEYEVENTF_UNICODE, MAPVK_VK_TO_VSC_EX, MapVirtualKeyExW, ToUnicodeEx, VK_CAPITAL, VK_CONTROL,
    VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT, VkKeyScanExW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GA_PARENT, GUI_INMENUMODE, GUI_INMOVESIZE, GUI_POPUPMENUMODE, GUI_SYSTEMMENUMODE,
    GUITHREADINFO, GetAncestor, GetClassNameW, GetGUIThreadInfo, GetWindowThreadProcessId,
};

use super::{Control, caps_lock_on, keybd};

/// 只沿前台焦点的父窗口链查找，不枚举后台虚拟机，也不读取窗口标题。
fn console_focus() -> Option<HWND> {
    let mut gui = GUITHREADINFO {
        cbSize: size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    unsafe { GetGUIThreadInfo(0, &mut gui) }.ok()?;
    console_in(&gui)
}

fn console_in(gui: &GUITHREADINFO) -> Option<HWND> {
    let busy = GUI_INMENUMODE | GUI_INMOVESIZE | GUI_POPUPMENUMODE | GUI_SYSTEMMENUMODE;
    if (gui.flags & busy).0 != 0 {
        return None;
    }
    let mut window = gui.hwndFocus;
    let mut name = [0; 64];
    for _ in 0..16 {
        if window.is_invalid() {
            break;
        }
        let n = unsafe { GetClassNameW(window, &mut name) } as usize;
        if name[..n].iter().copied().eq("MKSEmbedded".encode_utf16()) {
            return Some(gui.hwndFocus);
        }
        if window == gui.hwndActive {
            break;
        }
        window = unsafe { GetAncestor(window, GA_PARENT) };
    }
    None
}

fn unicode(text: &str) -> Vec<INPUT> {
    let mut batch = Vec::with_capacity(text.len() * 2);
    for unit in text.encode_utf16() {
        batch.push(keybd(0, unit, KEYEVENTF_UNICODE));
        batch.push(keybd(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
    }
    batch
}

/// 用焦点线程的布局反查按键。只允许普通键或 Shift + 普通键，不合成 Ctrl、Alt 或 AltGr 快捷键。
fn stroke(unit: u16, layout: HKL, caps: bool) -> Option<(u16, bool)> {
    let [vk, mods] = unsafe { VkKeyScanExW(unit, layout) }.to_le_bytes();
    if mods > 1 {
        return None; // 包括没有对应按键的 -1
    }
    let scan = unsafe { MapVirtualKeyExW(vk.into(), MAPVK_VK_TO_VSC_EX, Some(layout)) };
    if !(1..=0x7f).contains(&scan) {
        return None;
    }
    // VkKeyScanExW 不考虑 Caps Lock。正向核对字符，也排除死键；标志位 2 表示不改变键盘状态。
    let mut state = [0; 256];
    state[VK_CAPITAL.0 as usize] = caps.into();
    for shift in [mods == 1, mods != 1] {
        state[VK_SHIFT.0 as usize] = if shift { 0x80 } else { 0 };
        let mut out = [0; 4];
        let n = unsafe { ToUnicodeEx(vk.into(), scan, &state, &mut out, 4, Some(layout)) };
        if n == 1 && out[0] == unit {
            return Some((scan as u16, shift));
        }
    }
    None
}

/// 先转换整段，再一次性 SendInput。遇到不能表示的文字时不发送前缀，也不能退回到会误触按键的 Unicode。
fn scan_codes(
    text: &str,
    mut lookup: impl FnMut(u16) -> Option<(u16, bool)>,
) -> Option<Vec<INPUT>> {
    const SHIFT: u16 = 0x2a;
    let mut batch = Vec::with_capacity(text.len() * 2);
    for ch in text.chars() {
        if ch.is_control() {
            return None; // 粘贴的换行、Tab 不变成执行命令、切换焦点
        }
        let (scan, shift) = lookup(u16::try_from(ch as u32).ok()?)?;
        if shift {
            batch.push(keybd(0, SHIFT, KEYEVENTF_SCANCODE));
        }
        batch.push(keybd(0, scan, KEYEVENTF_SCANCODE));
        batch.push(keybd(0, scan, KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP));
        if shift {
            batch.push(keybd(0, SHIFT, KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP));
        }
    }
    Some(batch)
}

/// 本批按键都是成对嵌套的。只注入了一部分时，倒序补松开，不重放文字。
fn send_keys(batch: &[INPUT], mut inject: impl FnMut(&[INPUT]) -> usize) {
    let n = inject(batch);
    if n == 0 || n == batch.len() {
        return;
    }
    let mut release = Vec::new();
    for input in &batch[..n] {
        let key = unsafe { input.Anonymous.ki };
        if key.dwFlags.contains(KEYEVENTF_KEYUP) {
            release.pop();
        } else {
            release.push(keybd(0, key.wScan, KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP));
        }
    }
    if !release.is_empty() {
        release.reverse();
        inject(&release);
    }
}

fn dispatch_if(batch: &[INPUT], permitted: impl Fn() -> bool, dispatch: impl FnOnce(&[INPUT])) {
    if permitted() {
        dispatch(batch);
    }
}

pub(super) fn send<'a>(text: &str, held: impl Iterator<Item = &'a Control>) {
    send_if(text, held, || true);
}

pub(super) fn send_if<'a>(
    text: &str,
    mut held: impl Iterator<Item = &'a Control>,
    permitted: impl Fn() -> bool,
) {
    if text.is_empty() {
        return;
    }
    let Some(focus) = console_focus() else {
        let batch = unicode(text);
        dispatch_if(&batch, permitted, |keys| {
            super::send(None, keys);
        });
        return;
    };
    // 不替任何会话松键，也不让本机按住的修饰键把文字变成快捷键。
    if held.any(|control| matches!(control, Control::Key(_))) {
        return;
    }
    let thread = unsafe { GetWindowThreadProcessId(focus, None) };
    if thread == 0 {
        return;
    }
    let layout = unsafe { GetKeyboardLayout(thread) };
    if layout.is_invalid() {
        return;
    }
    let caps = caps_lock_on();
    let Some(batch) = scan_codes(text, |unit| stroke(unit, layout, caps)) else {
        tracing::debug!(
            "VMware console cannot type this text as keystrokes; use clipboard sharing"
        );
        return;
    };
    if [VK_SHIFT, VK_CONTROL, VK_MENU, VK_LWIN, VK_RWIN]
        .iter()
        .any(|vk| unsafe { GetAsyncKeyState(vk.0.into()) } < 0)
        || console_focus() != Some(focus)
    {
        return;
    }
    dispatch_if(&batch, permitted, |keys| {
        send_keys(keys, |keys| super::send(None, keys));
    });
}

#[cfg(test)]
mod dispatch_tests;
#[cfg(test)]
mod tests;
