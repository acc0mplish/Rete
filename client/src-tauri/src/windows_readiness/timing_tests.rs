#[test]
fn stalled_probe_preserves_start_time_even_when_service_is_unknown() {
    for service in ["running", "unknown"] {
        let now = Cell::new(SAMPLED_AT);
        let mut output = Vec::new();
        let exit = dispatch(
            args(&[FLAG, "pc1", "1"]),
            || {
                now.set(now.get() + 46_000);
                Some(("system", service))
            },
            || Ok(now.get()),
            &mut output,
            never_start,
        );
        assert_eq!(exit, ExitCode::SUCCESS);
        let value: serde_json::Value = serde_json::from_slice(&output).unwrap();
        let sampled = value["sampledAt"].as_u64().unwrap();
        assert_eq!(sampled, SAMPLED_AT);
        assert!(now.get() - sampled > 45_000);
    }
}

#[test]
fn clock_failure_prevents_probe_and_output() {
    let mut output = Vec::new();
    let exit = dispatch(
        args(&[FLAG, "pc1", "1"]),
        || panic!("clock failure invoked the probe"),
        || Err(io::Error::other("clock unavailable")),
        &mut output,
        never_start,
    );
    assert_eq!(exit, ExitCode::FAILURE);
    assert!(output.is_empty());
}
