use super::*;
use tokio::io::AsyncWriteExt;

const COMMITS_ENV: &str = "RETE_TEST_IME_COMMITS";
const COMMITS: [&str; 8] = ["각", "닭", "한", "\u{97D3}", "A", "글", "한", "한"];
const VERIFIER: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../scripts/verify-wlr-korean.py");
const POLL: Duration = Duration::from_millis(50);

pub(super) async fn verify_if_enabled(
    session: &mut Established,
    coordinates: (f32, f32),
    active: impl Fn() -> bool,
) {
    let Some(raw) = std::env::var_os(COMMITS_ENV) else {
        return;
    };
    let parsed = raw
        .to_str()
        .and_then(|raw| serde_json::from_str::<[String; COMMITS.len()]>(raw).ok());
    assert!(
        parsed.is_some_and(|commits| commits.each_ref().map(String::as_str) == COMMITS),
        "invalid {COMMITS_ENV}"
    );
    assert!(std::path::Path::new(VERIFIER).is_file(), "missing Korean wev verifier");

    let message = ControllerMsg::Input {
        t: crate::host::clock::us(Instant::now()),
        events: COMMITS
            .into_iter()
            .map(|text| InputEvent::Text { text: text.into() })
            .collect(),
    };
    assert!(active(), "session ended before Korean input");
    assert_eq!(isolation::check(), coordinates);
    timeout(STAGE, send(session, &message))
        .await
        .expect("Korean input send timed out");

    timeout(STAGE, async {
        loop {
            assert!(active(), "session ended before Korean input was observed");
            let log = fs::read(WEV_LOG).expect("read fixture wev log");
            sleep(POLL).await;
            if !log.ends_with(b"\n") || log != fs::read(WEV_LOG).expect("read fixture wev log") {
                continue;
            }
            let verified = verify_snapshot(&log).await;
            assert!(active(), "session ended during Korean wev verification");
            if verified && log == fs::read(WEV_LOG).expect("read fixture wev log") {
                break;
            }
        }
    })
    .await
    .expect("complete Korean wev verification timed out");
}

async fn verify_snapshot(log: &[u8]) -> bool {
    let mut child = Command::new("python3")
        .args(["-B", VERIFIER])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("start Korean wev verifier");
    // Feed the same snapshot checked for stability on both sides of verification.
    let mut stdin = child.stdin.take().expect("open Korean wev verifier stdin");
    let written = stdin.write_all(log).await;
    drop(stdin);
    let status = child.wait().await.expect("wait for Korean wev verifier");
    status.success() && written.is_ok()
}
