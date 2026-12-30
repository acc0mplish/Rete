#![cfg(all(feature = "client", any(target_os = "macos", target_os = "linux")))]

#[path = "carrier_baseline/fixture.rs"]
mod fixture;
#[path = "carrier_baseline/sample.rs"]
mod sample;

use std::time::{Duration, Instant};

use fixture::Fixture;
use rete_link::net::{LinkConfig, connect_signal};
use rete_proto::{Role, SIGNAL_VERSION};
use sample::{ms, requests};
use serde_json::{Value, json};

async fn measure(config: &LinkConfig, generation: u8) -> Value {
    let started = Instant::now();
    let mut signal = connect_signal(config, Role::Controller, None)
        .await
        .expect("connect pinned loopback signal");
    let signal_connect_ms = ms(started);
    let mut samples = Vec::new();
    let mut refusals = Vec::new();
    for request in requests(generation) {
        match request.measure(&mut signal.send, &mut signal.recv).await {
            Ok(sample) => samples.push(sample),
            Err(refusal) => refusals.push(refusal),
        }
    }
    signal.send.finish().expect("finish sample requests");
    assert_eq!(signal.recv.read(&mut [0]).await.expect("read response EOF"), None);

    json!({
        "generation": generation,
        "signalConnectMs": signal_connect_ms,
        "counts": {
            "accepted": samples.len(),
            "stale": refusals.iter().filter(|&&status| status == "stale").count(),
            "invalid": refusals.iter().filter(|&&status| status == "invalid").count(),
        },
        "samples": samples,
        "refusals": refusals,
    })
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "explicit opt-in for the native loopback QUIC fixture"]
async fn carrier_baseline() {
    let report = tokio::time::timeout(Duration::from_secs(30), async {
        let fixture = Fixture::new();
        let config = fixture.config();
        let wrong_version = SIGNAL_VERSION ^ 1;
        let (rejected, ()) = tokio::join!(
            connect_signal(&config, Role::Controller, None),
            fixture.serve(wrong_version, 1),
        );
        assert!(matches!(
            rejected,
            Err(rete_link::Problem::Incompatible { server, client })
                if server == wrong_version && client == SIGNAL_VERSION
        ));

        let (initial, ()) = tokio::join!(measure(&config, 1), fixture.serve(SIGNAL_VERSION, 1));
        let mut reconnects = Vec::new();
        for _ in 0..3 {
            let started = Instant::now();
            let (mut reconnect, ()) =
                tokio::join!(measure(&config, 2), fixture.serve(SIGNAL_VERSION, 2));
            reconnect["cycleMs"] = json!(ms(started));
            reconnects.push(reconnect);
        }
        json!({
            "carrier": "quic",
            "syntheticResponseDelayMs": 0,
            "versionRefusal": { "server": wrong_version, "client": SIGNAL_VERSION },
            "initial": initial,
            "reconnects": reconnects,
        })
    })
    .await
    .expect("loopback baseline exceeded its deadline");
    println!("RETE_QUIC_BASELINE {report}");
}
