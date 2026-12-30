use serde::Serialize;
use tokio::sync::Semaphore;

#[cfg(target_os = "macos")]
#[path = "tailscale_accounts.rs"]
pub(crate) mod accounts;
#[path = "tailscale_process.rs"]
mod process;
#[cfg(target_os = "macos")]
#[path = "tailscale_profiles.rs"]
mod profiles;
#[path = "tailscale_status.rs"]
mod status;
#[cfg(test)]
#[path = "tailscale_tests.rs"]
mod tests;

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Peer {
    dns_name: Option<String>,
    ipv4: Option<String>,
    ipv6: Option<String>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub(crate) enum TailscaleResult {
    Ok { peers: Vec<Peer>, truncated: bool },
    Unavailable,
    SignedOut,
    Timeout,
    Invalid,
    Busy,
}

static STATUS_SLOT: Semaphore = Semaphore::const_new(1);

fn trusted_console(view: &tauri::Webview) -> bool {
    #[cfg(windows)]
    if crate::winsvc::is_agent() {
        return false;
    }
    view.label() == crate::CONSOLE
        && view.window().label() == crate::CONSOLE
        && crate::console::is_console_page(view)
}

#[tauri::command]
pub(crate) async fn tailscale_peers(view: tauri::Webview) -> TailscaleResult {
    if !trusted_console(&view) {
        return TailscaleResult::Unavailable;
    }
    let Ok(_permit) = STATUS_SLOT.try_acquire() else {
        return TailscaleResult::Busy;
    };
    let output = process::read_status().await;
    if !trusted_console(&view) {
        return TailscaleResult::Unavailable;
    }
    match output {
        Ok(bytes) => status::parse(&bytes),
        Err(result) => result,
    }
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn tailscale_login(view: tauri::Webview) -> bool {
    if !trusted_console(&view) {
        return false;
    }
    let Ok(_permit) = STATUS_SLOT.try_acquire() else {
        return false;
    };
    let signed_out = match process::read_status().await {
        Ok(bytes) => trusted_console(&view) && status::parse(&bytes) == TailscaleResult::SignedOut,
        Err(_) => false,
    };
    if !signed_out || !trusted_console(&view) {
        return false;
    }
    let Ok(exit_ok) = tokio::time::timeout(login::MAX_LOGIN_DURATION, login::run(&view)).await
    else {
        return false;
    };
    exit_ok && trusted_console(&view)
}

#[cfg(target_os = "macos")]
mod login {
    use super::*;
    use std::process::Stdio;
    use std::time::Duration;
    use tokio::io::AsyncReadExt;
    use tokio::process::Command;

    const TAILSCALE_BIN: &str = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
    const OPEN_BIN: &str = "/usr/bin/open";
    const LOGIN_URL_PREFIX: &str = "https://login.tailscale.com/a/";
    const MAX_TOKEN_LEN: usize = 256;
    pub(super) const MAX_LINE_LEN: usize = 4096;
    const MAX_TOTAL_SCAN: usize = 64 * 1024;
    pub(super) const MAX_LOGIN_DURATION: Duration = Duration::from_secs(125);

    fn is_token_byte(b: u8) -> bool {
        b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
    }

    pub(super) fn is_login_url(url: &str) -> bool {
        let Some(token) = url.strip_prefix(LOGIN_URL_PREFIX) else {
            return false;
        };
        !token.is_empty() && token.len() <= MAX_TOKEN_LEN && token.bytes().all(is_token_byte)
    }

    pub(super) fn find_login_url(line: &[u8]) -> Option<String> {
        let prefix = LOGIN_URL_PREFIX.as_bytes();
        let mut i = 0;
        while i + prefix.len() <= line.len() {
            if &line[i..i + prefix.len()] == prefix {
                let preceded_ok = i == 0 || line[i - 1].is_ascii_whitespace();
                let mut j = i + prefix.len();
                while j < line.len() && is_token_byte(line[j]) {
                    j += 1;
                }
                let followed_ok = j == line.len() || line[j].is_ascii_whitespace();
                if preceded_ok && followed_ok {
                    if let Ok(candidate) = std::str::from_utf8(&line[i..j]) {
                        if is_login_url(candidate) {
                            return Some(candidate.to_owned());
                        }
                    }
                }
                i = j.max(i + 1);
            } else {
                i += 1;
            }
        }
        None
    }

    pub(super) struct LineScanner {
        line: Vec<u8>,
        overflow: bool,
        scanned: usize,
        found: bool,
    }

    impl LineScanner {
        pub(super) fn new() -> Self {
            Self {
                line: Vec::new(),
                overflow: false,
                scanned: 0,
                found: false,
            }
        }

        pub(super) fn feed(&mut self, chunk: &[u8]) -> Option<String> {
            for &b in chunk {
                if self.found || self.scanned >= MAX_TOTAL_SCAN {
                    break;
                }
                self.scanned += 1;
                if b == b'\n' {
                    if let Some(url) = self.finish_line() {
                        return Some(url);
                    }
                } else if !self.overflow {
                    if self.line.len() < MAX_LINE_LEN {
                        self.line.push(b);
                    } else {
                        self.line.clear();
                        self.overflow = true;
                    }
                }
            }
            None
        }

        pub(super) fn finish(&mut self) -> Option<String> {
            if self.found || self.overflow || self.line.is_empty() || self.scanned >= MAX_TOTAL_SCAN
            {
                self.line.clear();
                self.overflow = false;
                return None;
            }
            self.finish_line()
        }

        fn finish_line(&mut self) -> Option<String> {
            let url = if self.overflow {
                None
            } else {
                find_login_url(&self.line)
            };
            self.line.clear();
            self.overflow = false;
            if url.is_some() {
                self.found = true;
            }
            url
        }
    }

    async fn open_once(view: &tauri::Webview, opened: &mut bool, url: &str) {
        if *opened {
            return;
        }
        *opened = true;
        if !trusted_console(view) {
            return;
        }
        let _ = Command::new(OPEN_BIN)
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .status()
            .await;
    }

    pub(super) async fn run(view: &tauri::Webview) -> bool {
        let mut child = match Command::new(TAILSCALE_BIN)
            .args(["login", "--timeout=2m"])
            .env_clear()
            .env("SHLVL", "1")
            .env("TERM", "dumb")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
        {
            Ok(child) => child,
            Err(_) => return false,
        };
        let Some(mut stdout) = child.stdout.take() else {
            return false;
        };
        let Some(mut stderr) = child.stderr.take() else {
            return false;
        };

        let mut out_scanner = LineScanner::new();
        let mut err_scanner = LineScanner::new();
        let mut out_buf = [0u8; 2048];
        let mut err_buf = [0u8; 2048];
        let mut stdout_open = true;
        let mut stderr_open = true;
        let mut child_done = false;
        let mut exit_ok = false;
        let mut opened = false;

        let wait = child.wait();
        tokio::pin!(wait);
        loop {
            if child_done && !stdout_open && !stderr_open {
                break;
            }
            tokio::select! {
                res = &mut wait, if !child_done => {
                    child_done = true;
                    exit_ok = matches!(res, Ok(status) if status.success());
                }
                res = stdout.read(&mut out_buf), if stdout_open => {
                    match res {
                        Ok(0) => {
                            stdout_open = false;
                            if let Some(url) = out_scanner.finish() {
                                open_once(view, &mut opened, &url).await;
                            }
                        }
                        Ok(n) => {
                            if let Some(url) = out_scanner.feed(&out_buf[..n]) {
                                open_once(view, &mut opened, &url).await;
                            }
                        }
                        Err(_) => stdout_open = false,
                    }
                }
                res = stderr.read(&mut err_buf), if stderr_open => {
                    match res {
                        Ok(0) => {
                            stderr_open = false;
                            if let Some(url) = err_scanner.finish() {
                                open_once(view, &mut opened, &url).await;
                            }
                        }
                        Ok(n) => {
                            if let Some(url) = err_scanner.feed(&err_buf[..n]) {
                                open_once(view, &mut opened, &url).await;
                            }
                        }
                        Err(_) => stderr_open = false,
                    }
                }
            }
        }
        exit_ok
    }
}

#[cfg(all(test, target_os = "macos"))]
mod login_tests {
    use super::login::{LineScanner, MAX_LINE_LEN, find_login_url, is_login_url};

    #[test]
    fn accepts_exact_login_urls() {
        assert!(is_login_url("https://login.tailscale.com/a/a"));
        assert!(is_login_url("https://login.tailscale.com/a/abc123XYZ_-"));
        let long = format!("https://login.tailscale.com/a/{}", "a".repeat(256));
        assert!(is_login_url(&long));
    }

    #[test]
    fn rejects_other_urls_and_tokens() {
        let too_long = format!("https://login.tailscale.com/a/{}", "a".repeat(257));
        for bad in [
            "",
            "https://login.tailscale.com/a/",
            "http://login.tailscale.com/a/abc",
            "https://login.tailscale.com/aish/abc",
            "https://login.tailscale.com/a/abc/def",
            "https://login.tailscale.com/a/abc?x=1",
            "https://login.tailscale.com/a/abc#frag",
            "https://login.tailscale.com/a/abc%20",
            "https://login.tailscale.com/a/ab.c",
            "https://login.tailscale.com/a/ab=c",
            "https://login.tailscale.com/a/abc\r\n",
            "https://login.tailscale.com/a/é",
            "https://evil.example/?u=https://login.tailscale.com/a/abc",
            &too_long,
        ] {
            assert!(!is_login_url(bad), "should reject {bad:?}");
        }
    }

    #[test]
    fn finds_only_bounded_login_url_in_line() {
        assert_eq!(
            find_login_url(b"To authenticate, visit: https://login.tailscale.com/a/abc123_-"),
            Some("https://login.tailscale.com/a/abc123_-".to_owned())
        );
        assert_eq!(
            find_login_url(b"\thttps://login.tailscale.com/a/x\r"),
            Some("https://login.tailscale.com/a/x".to_owned())
        );
        for none in [
            &b"https://login.tailscale.com/a/xhttps://login.tailscale.com/a/abc"[..],
            b"xhttps://login.tailscale.com/a/abc",
            b"visit:https://login.tailscale.com/a/abc",
            b"https://login.tailscale.com/a/abc.",
            b"https://login.tailscale.com/a/abc?x",
            b"https://login.tailscale.com/aish/abc",
            b"https://login.tailscale.com/a/",
            b"no link here",
        ] {
            assert_eq!(find_login_url(none), None);
        }
        let first_bad = b"https://login.tailscale.com/a/bad! https://login.tailscale.com/a/good";
        assert_eq!(
            find_login_url(first_bad),
            Some("https://login.tailscale.com/a/good".to_owned())
        );
    }

    #[test]
    fn scanner_handles_chunks_bounds_and_first_only() {
        let mut scanner = LineScanner::new();
        assert_eq!(
            scanner.feed(b"To authenticate, visit: https://login.tail"),
            None
        );
        assert_eq!(
            scanner.feed(b"scale.com/a/abc123\nhttps://login.tailscale.com/a/second\n"),
            Some("https://login.tailscale.com/a/abc123".to_owned())
        );
        assert_eq!(scanner.feed(b"https://login.tailscale.com/a/third\n"), None);

        let mut overflow = LineScanner::new();
        let mut long_line = vec![b' '; MAX_LINE_LEN];
        long_line.extend_from_slice(b"https://login.tailscale.com/a/abc\n");
        assert_eq!(overflow.feed(&long_line), None);
        assert_eq!(overflow.finish(), None);

        let mut at_limit = LineScanner::new();
        let mut line = vec![b' '; MAX_LINE_LEN];
        line.truncate(MAX_LINE_LEN - 32);
        line.extend_from_slice(b"https://login.tailscale.com/a/ok\n");
        assert_eq!(
            at_limit.feed(&line),
            Some("https://login.tailscale.com/a/ok".to_owned())
        );

        let mut eof = LineScanner::new();
        assert_eq!(eof.feed(b"https://login.tailscale.com/a/tail"), None);
        assert_eq!(
            eof.finish(),
            Some("https://login.tailscale.com/a/tail".to_owned())
        );
    }
}
