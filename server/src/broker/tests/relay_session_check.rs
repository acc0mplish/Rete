use super::*;

#[path = "relay_session_peer.rs"]
mod peer;
#[path = "relay_session_sample.rs"]
mod sample;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "opt-in loopback relay timing and reconnect correctness"]
async fn relay_session_reconnect_performance() {
    timeout(Duration::from_secs(300), async {
        let (broker, cfg) = start().await;
        let (mut host, id) = register(&cfg, None).await;
        let (host_router, _routing) = Router::start(&host.conn);
        let gate = KnownGate(Identity::generate());

        let mut first = peer::connect(&cfg, &mut host, &host_router, id.code, &gate, None).await;
        sample::measure(&mut first, "before", b'a').await;
        let old_sid = first.link.session_id;
        let old_resume = first.resume;
        let stale_input = sample::seal_input(&mut first.link, 0, "old-session".into());
        first.signal.conn.close(0u32.into(), b"");
        drop(first);
        wait_until("the disconnected session is removed", || {
            !broker.sessions.lock().contains_key(&old_sid)
        })
        .await;

        let mut second = peer::connect(
            &cfg,
            &mut host,
            &host_router,
            id.code,
            &gate,
            Some(old_resume),
        )
        .await;
        assert!(second.link.session_id != old_sid, "session ID was reused");
        peer::reject_stale_input(&second.signal.conn, old_sid, stale_input).await;
        sample::measure(&mut second, "after", b'b').await;
    })
    .await
    .expect("loopback reconnect exercise timed out");
}
