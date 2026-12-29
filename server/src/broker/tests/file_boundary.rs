use self::file_stream_fixture::FileDirection;
use super::{
    Config, Role, ServerMsg, SessionLane, ask, connect_signal, next, register, start_cfg,
    test_config,
};
use rete_proto::files::wire_size;
use std::time::Duration;
use tokio::time::timeout;

#[path = "file_stream_fixture.rs"]
mod file_stream_fixture;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "explicit 50 MiB loopback file transfers in both directions"]
async fn default_file_limit_loopback_both_directions() {
    let limit = Config::DEFAULT_FILE_LIMIT;
    assert_eq!(limit, 50 << 20);
    exercise_boundary(test_config(None), limit).await;
}

#[tokio::test]
async fn small_file_limit_loopback_recovers_after_reset_and_cancel() {
    let limit = 64 << 10;
    exercise_boundary(
        Config {
            file_limit: Some(limit),
            ..test_config(None)
        },
        limit,
    )
    .await;
}

async fn exercise_boundary(config: Config, limit: u64) {
    let (broker, config) = start_cfg(config).await;
    let (host, controller, session_id) = timeout(Duration::from_secs(10), async {
        let (mut host, registration) = register(&config, None).await;
        let mut controller = connect_signal(&config, Role::Controller, None)
            .await
            .unwrap();
        assert_eq!(host.file_limit, Some(limit));
        assert_eq!(controller.file_limit, Some(limit));
        let session_id = ask(&mut controller, 1, registration.code, None)
            .await
            .unwrap()
            .session_id;
        assert!(matches!(
            next(&mut host).await,
            ServerMsg::Incoming { session_id: incoming, .. } if incoming == session_id
        ));
        (host, controller, session_id)
    })
    .await
    .expect("broker peer setup stalled");

    let host_to_controller = FileDirection::new(&host.conn, &controller.conn, session_id);
    let controller_to_host = FileDirection::new(&controller.conn, &host.conn, session_id);
    // Keep both control lanes open across every reset and cancel.
    let _controls = timeout(Duration::from_secs(10), async {
        tokio::join!(
            host_to_controller.open(SessionLane::Control),
            controller_to_host.open(SessionLane::Control),
        )
    })
    .await
    .expect("broker control lanes stalled");
    assert_eq!(broker.session_counts(), (1, 0));

    let wire_limit = wire_size(limit);
    for (name, direction) in [
        ("host to controller", host_to_controller),
        ("controller to host", controller_to_host),
    ] {
        for size in [limit - 1, limit, limit + 1] {
            assert_eq!(
                wire_size(size).cmp(&wire_limit),
                size.cmp(&limit),
                "wire boundary for {size} payload bytes"
            );
            timeout(
                Duration::from_secs(120),
                direction.transfer(wire_size(size), wire_limit),
            )
            .await
            .unwrap_or_else(|_| panic!("{name}: {size}-byte transfer stalled"));
        }

        // The over-limit reset must leave the same session usable.
        timeout(
            Duration::from_secs(10),
            direction.transfer(wire_size(257), wire_limit),
        )
        .await
        .unwrap_or_else(|_| panic!("{name}: transfer after relay reset stalled"));

        timeout(Duration::from_secs(10), direction.cancel())
            .await
            .unwrap_or_else(|_| panic!("{name}: cancellation stalled"));
        timeout(
            Duration::from_secs(10),
            direction.transfer(wire_size(513), wire_limit),
        )
        .await
        .unwrap_or_else(|_| panic!("{name}: transfer after cancellation stalled"));
        assert_eq!(broker.session_counts(), (1, 0));
    }
}
