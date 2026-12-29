use super::{TailscaleResult, process, status};
use serde_json::{Value, json};
use std::{future::pending, time::Duration};

fn running(peers: Value) -> Value {
    json!({
        "BackendState": "Running",
        "CurrentTailnet": {"MagicDNSSuffix": "home.ts.net", "MagicDNSEnabled": true},
        "Self": {
            "ID": "self",
            "PublicKey": "self-key",
            "DNSName": "self.home.ts.net.",
            "TailscaleIPs": ["100.64.0.1", "fd7a:115c:a1e0::1"]
        },
        "User": {"1": {"LoginName": "private@example.test"}},
        "Peer": peers
    })
}

fn wire(payload: Value) -> Value {
    let result = status::parse(&serde_json::to_vec(&payload).unwrap());
    serde_json::to_value(result).unwrap()
}

#[test]
fn projects_only_tailnet_candidates_and_excludes_self() {
    let payload = running(json!({
        "self-key": {"DNSName": "alias.home.ts.net."},
        "self-id": {"ID": "self", "DNSName": "alias.home.ts.net."},
        "self-address": {"TailscaleIPs": ["fd7a:115c:a1e0:0:0:0:0:1", "100.64.0.9"]},
        "self-name": {"DNSName": "SELF.home.ts.net"},
        "a": {
            "DNSName": "Relay-1.Home.TS.NET.",
            "HostName": "private-host",
            "UserID": 1,
            "PublicKey": "private-key",
            "TailscaleIPs": ["192.0.2.1", "100.63.255.255", "100.64.0.2", "fd7a:115c:a1e1::2"]
        },
        "b": {"DNSName": "relay.evilhome.ts.net.", "TailscaleIPs": ["100.128.0.0", "fd7a:115c:a1e0::2"]},
        "c": {"DNSName": "relay.home.ts.net.evil."},
        "d": {"DNSName": "bad_label.home.ts.net."},
        "e": {"DNSName": "home.ts.net."},
        "f": {"DNSName": "relay.home.ts.net.."},
        "g": {"DNSName": "relay.home.ts.net:80"}
    }));
    assert_eq!(
        wire(payload),
        json!({
            "status": "ok",
            "peers": [
                {"dnsName": "relay-1.home.ts.net", "ipv4": "100.64.0.2", "ipv6": null},
                {"dnsName": null, "ipv4": null, "ipv6": "fd7a:115c:a1e0::2"}
            ],
            "truncated": false
        })
    );
}

#[test]
fn omits_dns_when_disabled_or_suffix_missing() {
    let mut payload = running(json!({"a": {
        "DNSName": "relay.home.ts.net.",
        "TailscaleIPs": ["100.127.255.255"]
    }}));
    payload["CurrentTailnet"]["MagicDNSEnabled"] = json!(false);
    let expected = json!({
        "status": "ok",
        "peers": [{"dnsName": null, "ipv4": "100.127.255.255", "ipv6": null}],
        "truncated": false
    });
    assert_eq!(wire(payload.clone()), expected);
    payload["CurrentTailnet"] = Value::Null;
    assert_eq!(wire(payload.clone()), expected);
    payload["CurrentTailnet"] = json!({"MagicDNSSuffix": "example.test"});
    payload["Peer"]["a"]["DNSName"] = json!("relay.example.test.");
    assert_eq!(wire(payload), expected);
}

#[test]
fn caps_unique_visible_peers_and_only_flags_actual_overflow() {
    let mut peers = serde_json::Map::new();
    for index in 2..=101 {
        peers.insert(
            index.to_string(),
            json!({"TailscaleIPs": [format!("100.64.0.{index}")]}),
        );
    }
    peers.insert(
        "z-duplicate".into(),
        json!({"TailscaleIPs": ["100.64.0.2"]}),
    );
    peers.insert("z-hidden".into(), json!({"TailscaleIPs": ["192.0.2.1"]}));
    let result = wire(running(Value::Object(peers.clone())));
    assert_eq!(result["peers"].as_array().unwrap().len(), 100);
    assert_eq!(result["truncated"], false);

    peers.insert(
        "z-overflow".into(),
        json!({"TailscaleIPs": ["100.64.0.102"]}),
    );
    let result = wire(running(Value::Object(peers)));
    assert_eq!(result["peers"].as_array().unwrap().len(), 100);
    assert_eq!(result["truncated"], true);
}

#[test]
fn status_errors_have_no_payload() {
    for (state, expected) in [
        ("NeedsLogin", "signedOut"),
        ("Stopped", "unavailable"),
        ("running", "invalid"),
        ("Running ", "invalid"),
    ] {
        assert_eq!(
            wire(json!({"BackendState": state, "Self": "secret"})),
            json!({"status": expected})
        );
    }
    assert_eq!(status::parse(b"{"), TailscaleResult::Invalid);
    assert_eq!(wire(running(json!([]))), json!({"status": "invalid"}));
    assert_eq!(
        wire(json!({"BackendState": "Running"})),
        json!({"status": "invalid"})
    );
    assert_eq!(wire(running(Value::Null))["peers"], json!([]));
}

#[tokio::test]
async fn status_deadline_cancels_a_pending_operation() {
    struct MarkDrop<'a>(&'a mut bool);
    impl Drop for MarkDrop<'_> {
        fn drop(&mut self) {
            *self.0 = true;
        }
    }

    let mut dropped = false;
    let guard = MarkDrop(&mut dropped);
    let result = process::with_deadline(Duration::from_millis(1), async move {
        let _guard = guard;
        pending::<Result<(), TailscaleResult>>().await
    })
    .await;
    assert_eq!(result, Err(TailscaleResult::Timeout));
    assert!(dropped);
}

#[tokio::test]
async fn status_output_is_bounded() {
    let bytes = vec![0; 1024 * 1024 + 1];
    assert_eq!(
        process::read_bounded(&bytes[..bytes.len() - 1])
            .await
            .unwrap()
            .len(),
        bytes.len() - 1
    );
    assert_eq!(
        process::read_bounded(&bytes[..]).await,
        Err(TailscaleResult::Invalid)
    );
}
