#[tokio::test]
async fn a_kick_during_the_handshake_prevents_start() {
    // current-thread runtime: send before yielding, so drive first sees the pending kick.
    for admission in [Admission::Known, Admission::Paired] {
        let mut h = session(admission);
        h.kick.send_replace(ByeReason::Kicked);
        assert!(matches!(
            h.received().await[..],
            [HostMsg::Bye(ByeReason::Kicked)]
        ));
        assert!(h.log.take().is_empty());
        assert!(h.task.await.unwrap().is_ok());
        assert_eq!(h.log.input_revocations(), 1);
    }
}

#[tokio::test]
async fn stopping_sharing_ends_the_session_without_waiting_for_the_controller() {
    let mut h = session(Admission::Known);
    h.received().await;
    drop(h.events);
    assert!(h.task.await.unwrap().is_ok());
    assert_eq!(h.log.input_revocations(), 1);
    let frame = h.control.try_recv().unwrap();
    assert!(matches!(
        framing::decode_known(&frame[framing::PREFIX..]).unwrap(),
        HostMsg::Bye(ByeReason::Kicked)
    ));
}

#[tokio::test]
async fn kicked() {
    for admission in [Admission::Known, Admission::Paired] {
        let mut h = session(admission);
        h.settle().await;
        h.kick.send_replace(ByeReason::CodeChanged);
        assert!((&mut h.task).await.unwrap().is_ok());
        assert_eq!(h.log.input_revocations(), 1);
        let got = h.received().await;
        assert!(
            matches!(got.last(), Some(HostMsg::Bye(ByeReason::CodeChanged))),
            "{got:?}"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn a_silent_controller_times_out() {
    let h = session(Admission::Known);
    let err = h.task.await.unwrap().unwrap_err();
    assert_eq!(h.log.input_revocations(), 1);
    assert!(err.to_string().contains("stopped responding"), "{err}");
}
