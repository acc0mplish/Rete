use std::{
    path::Path,
    process::{Child, Command},
    time::Duration,
};

use super::{browser_session_https, browser_session_routes};

struct ChromeRun(Child);

impl Drop for ChromeRun {
    fn drop(&mut self) {
        if matches!(self.0.try_wait(), Ok(None) | Err(_)) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

#[tokio::test]
#[ignore = "requires local Google Chrome and Python Playwright"]
async fn browser_session_chrome_lifecycle() {
    let (origin, pin, mut server) =
        browser_session_https::listen(browser_session_routes::router()).await;
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/browser_session_chrome.py");
    let mut browser = ChromeRun(
        Command::new("python3")
            .arg("-E")
            .arg(script)
            .arg(origin)
            .arg(pin)
            .spawn()
            .expect("start local Chrome fixture script"),
    );
    let status = tokio::time::timeout(Duration::from_secs(90), async {
        loop {
            if let Some(status) = browser.0.try_wait().expect("poll Chrome fixture") {
                break status;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("Chrome fixture deadline");
    assert!(status.success(), "Chrome fixture exited with {status}");
    server.shutdown().await;
}
