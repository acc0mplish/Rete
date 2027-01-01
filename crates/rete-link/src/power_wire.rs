//! Remote host power status and session sleep-hold frames carried over
//! SESSION 2's existing `ModuleBulk` envelope with the core-owned extension id 0.
//!
//! Host frames (Status, Result) use the fixed even host subsession id;
//! controller frames (Acquire, Release) use the fixed odd controller subsession
//! id. Both directions are `EnvelopeKind::Data` on `ModuleBulk` so the frozen
//! bulk-lane kind rule holds. Payloads are strict camelCase JSON with unknown
//! fields rejected and explicit nulls for absent optional values.

#[cfg(feature = "client")]
mod imp {
    use rete_proto::envelope::{EnvelopeHeader, EnvelopeKind};
    use serde::{Deserialize, Serialize};

    /// Core-owned extension id (same convention as watermark; no module owns it).
    pub const EXTENSION_ID: u16 = 0;
    pub const WIRE_VERSION: u16 = 1;
    /// Host-opened subsession id (non-zero and even): host -> controller.
    pub const HOST_SUBSESSION_ID: u32 = 0x5057_0002;
    /// Controller-opened subsession id (non-zero and odd): controller -> host.
    pub const CONTROLLER_SUBSESSION_ID: u32 = 0x5057_0001;
    /// Host status lifetime; the host refreshes every ~10s.
    pub const TTL_MS: u64 = 30_000;
    /// Receiver/latest bound; must stay within the client's 60_000ms window.
    pub const MAX_TTL_MS: u64 = 60_000;
    const MAX_PAYLOAD_BYTES: usize = 4096;
    const MAX_LEASE_ID_LEN: usize = 128;

    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "lowercase")]
    pub enum Access {
        Allowed,
        Excluded,
        Denied,
        Unsupported,
        Revoked,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "PascalCase")]
    pub enum HostPlatform {
        Macos,
        Windows,
        Linux,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub enum BatteryState {
        Battery,
        Charging,
        PluggedIn,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub enum Operation {
        Acquire,
        Release,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "lowercase")]
    pub enum Outcome {
        Ok,
        Denied,
        Unavailable,
        Unsupported,
        Stale,
        Failed,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub struct Battery {
        pub percent: u8,
        pub state: BatteryState,
    }

    impl Battery {
        pub fn valid(&self) -> bool {
            self.percent <= 100
        }
    }

    /// One host power wire frame. Strict JSON tagged by `kind`.
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(
        tag = "kind",
        rename_all = "camelCase",
        rename_all_fields = "camelCase",
        deny_unknown_fields
    )]
    pub enum Frame {
        Status {
            session_reference: u64,
            generation: u64,
            access: Access,
            host_platform: HostPlatform,
            negotiated_sleep_hold: bool,
            observed_at: u64,
            expires_at: u64,
            battery: Option<Battery>,
        },
        Result {
            session_reference: u64,
            request_id: u64,
            operation: Operation,
            outcome: Outcome,
            lease_id: Option<String>,
        },
        Acquire {
            request_id: u64,
        },
        Release {
            request_id: u64,
            lease_id: String,
        },
    }

    fn valid_lease_id(lease_id: &str) -> bool {
        !lease_id.is_empty()
            && lease_id.len() <= MAX_LEASE_ID_LEN
            && !lease_id.chars().any(char::is_control)
    }

    impl Frame {
        /// Direction-independent validation of frame fields and TTL/lease rules.
        pub fn valid(&self) -> bool {
            match self {
                Self::Status {
                    session_reference,
                    generation,
                    observed_at,
                    expires_at,
                    battery,
                    ..
                } => {
                    *generation > 0
                        && *session_reference > 0
                        && *expires_at > *observed_at
                        && *expires_at - *observed_at <= MAX_TTL_MS
                        && battery.as_ref().is_none_or(Battery::valid)
                }
                Self::Result {
                    request_id,
                    operation,
                    outcome,
                    lease_id,
                    ..
                } => {
                    if *request_id == 0 {
                        return false;
                    }
                    if *outcome != Outcome::Ok {
                        lease_id.is_none()
                    } else {
                        match operation {
                            Operation::Acquire => {
                                lease_id.as_deref().is_some_and(valid_lease_id)
                            }
                            Operation::Release => lease_id.is_none(),
                        }
                    }
                }
                Self::Acquire { request_id } => *request_id > 0,
                Self::Release {
                    request_id,
                    lease_id,
                } => *request_id > 0 && valid_lease_id(lease_id),
            }
        }

        /// Wrap this frame in a host -> controller bulk envelope header.
        pub fn host_header(&self) -> EnvelopeHeader {
            header_for(HOST_SUBSESSION_ID, self)
        }

        /// Wrap this frame in a controller -> host bulk envelope header.
        pub fn controller_header(&self) -> EnvelopeHeader {
            header_for(CONTROLLER_SUBSESSION_ID, self)
        }
    }

    fn json_string(value: &str) -> String {
        let mut out = String::with_capacity(value.len() + 2);
        out.push('"');
        for ch in value.chars() {
            match ch {
                '"' => out.push_str("\\\""),
                '\\' => out.push_str("\\\\"),
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                ch if ch.is_control() => out.push_str(&format!("\\u{:04x}", ch as u32)),
                ch => out.push(ch),
            }
        }
        out.push('"');
        out
    }

    fn access_str(access: Access) -> &'static str {
        match access {
            Access::Allowed => "allowed",
            Access::Excluded => "excluded",
            Access::Denied => "denied",
            Access::Unsupported => "unsupported",
            Access::Revoked => "revoked",
        }
    }

    fn platform_str(platform: HostPlatform) -> &'static str {
        match platform {
            HostPlatform::Macos => "Macos",
            HostPlatform::Windows => "Windows",
            HostPlatform::Linux => "Linux",
        }
    }

    fn battery_state_str(state: BatteryState) -> &'static str {
        match state {
            BatteryState::Battery => "battery",
            BatteryState::Charging => "charging",
            BatteryState::PluggedIn => "pluggedIn",
        }
    }

    fn operation_str(operation: Operation) -> &'static str {
        match operation {
            Operation::Acquire => "acquire",
            Operation::Release => "release",
        }
    }

    fn outcome_str(outcome: Outcome) -> &'static str {
        match outcome {
            Outcome::Ok => "ok",
            Outcome::Denied => "denied",
            Outcome::Unavailable => "unavailable",
            Outcome::Unsupported => "unsupported",
            Outcome::Stale => "stale",
            Outcome::Failed => "failed",
        }
    }

    fn encode_json(frame: &Frame) -> Vec<u8> {
        let payload = match frame {
            Frame::Status {
                session_reference,
                generation,
                access,
                host_platform,
                negotiated_sleep_hold,
                observed_at,
                expires_at,
                battery,
            } => {
                let battery = match battery {
                    Some(battery) => format!(
                        "{{\"percent\":{},\"state\":\"{}\"}}",
                        battery.percent,
                        battery_state_str(battery.state)
                    ),
                    None => "null".to_owned(),
                };
                format!(
                    "{{\"kind\":\"status\",\"sessionReference\":{},\"generation\":{},\"access\":\"{}\",\"hostPlatform\":\"{}\",\"negotiatedSleepHold\":{},\"observedAt\":{},\"expiresAt\":{},\"battery\":{}}}",
                    session_reference,
                    generation,
                    access_str(*access),
                    platform_str(*host_platform),
                    negotiated_sleep_hold,
                    observed_at,
                    expires_at,
                    battery
                )
            }
            Frame::Result {
                session_reference,
                request_id,
                operation,
                outcome,
                lease_id,
            } => {
                let lease = match lease_id {
                    Some(lease) => json_string(lease),
                    None => "null".to_owned(),
                };
                format!(
                    "{{\"kind\":\"result\",\"sessionReference\":{},\"requestId\":{},\"operation\":\"{}\",\"outcome\":\"{}\",\"leaseId\":{}}}",
                    session_reference,
                    request_id,
                    operation_str(*operation),
                    outcome_str(*outcome),
                    lease
                )
            }
            Frame::Acquire { request_id } => {
                format!("{{\"kind\":\"acquire\",\"requestId\":{request_id}}}")
            }
            Frame::Release {
                request_id,
                lease_id,
            } => format!(
                "{{\"kind\":\"release\",\"requestId\":{},\"leaseId\":{}}}",
                request_id,
                json_string(lease_id)
            ),
        };
        payload.into_bytes()
    }

    fn header_for(subsession_id: u32, frame: &Frame) -> EnvelopeHeader {
        let payload = encode_json(frame);
        EnvelopeHeader {
            extension_id: EXTENSION_ID,
            kind: EnvelopeKind::Data,
            wire_version: WIRE_VERSION,
            subsession_id,
            envelope_generation: 1,
            negotiated: None,
            refuse_reason: None,
            payload: Some(payload),
        }
    }

    fn payload_for(header: &EnvelopeHeader, subsession_id: u32) -> Option<&[u8]> {
        if header.extension_id != EXTENSION_ID
            || header.kind != EnvelopeKind::Data
            || header.wire_version != WIRE_VERSION
            || header.subsession_id != subsession_id
            || header.envelope_generation != 1
            || header.negotiated.is_some()
            || header.refuse_reason.is_some()
        {
            return None;
        }
        header
            .payload
            .as_deref()
            .filter(|payload| !payload.is_empty() && payload.len() <= MAX_PAYLOAD_BYTES)
    }

    /// Validate a host -> controller envelope header and return its JSON payload.
    pub fn host_payload(header: &EnvelopeHeader) -> Option<&[u8]> {
        payload_for(header, HOST_SUBSESSION_ID)
    }

    /// Validate a controller -> host envelope header and return its JSON payload.
    pub fn controller_payload(header: &EnvelopeHeader) -> Option<&[u8]> {
        payload_for(header, CONTROLLER_SUBSESSION_ID)
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use rete_proto::SessionLane;

        fn status() -> Frame {
            Frame::Status {
                session_reference: 7,
                generation: 1,
                access: Access::Allowed,
                host_platform: HostPlatform::Macos,
                negotiated_sleep_hold: true,
                observed_at: 1000,
                expires_at: 31_000,
                battery: Some(Battery {
                    percent: 57,
                    state: BatteryState::Charging,
                }),
            }
        }

        fn result_acquire_ok() -> Frame {
            Frame::Result {
                session_reference: 7,
                request_id: 4,
                operation: Operation::Acquire,
                outcome: Outcome::Ok,
                lease_id: Some("lease-7-1".into()),
            }
        }

        fn acquire() -> Frame {
            Frame::Acquire { request_id: 4 }
        }

        fn release() -> Frame {
            Frame::Release {
                request_id: 5,
                lease_id: "lease-7-1".into(),
            }
        }

        #[test]
        fn exact_json_roundtrips_for_every_frame() {
            let cases = [
                (
                    status(),
                    r#"{"kind":"status","sessionReference":7,"generation":1,"access":"allowed","hostPlatform":"Macos","negotiatedSleepHold":true,"observedAt":1000,"expiresAt":31000,"battery":{"percent":57,"state":"charging"}}"#,
                ),
                (
                    result_acquire_ok(),
                    r#"{"kind":"result","sessionReference":7,"requestId":4,"operation":"acquire","outcome":"ok","leaseId":"lease-7-1"}"#,
                ),
                (acquire(), r#"{"kind":"acquire","requestId":4}"#),
                (
                    release(),
                    r#"{"kind":"release","requestId":5,"leaseId":"lease-7-1"}"#,
                ),
            ];
            for (frame, expected) in cases {
                let json = serde_json::to_string(&frame).unwrap();
                assert_eq!(json, expected);
                let decoded: Frame = serde_json::from_str(expected).unwrap();
                assert_eq!(decoded, frame);
                assert!(decoded.valid(), "frame should validate: {expected}");
            }
            let no_battery = Frame::Status {
                session_reference: 7,
                generation: 1,
                access: Access::Allowed,
                host_platform: HostPlatform::Macos,
                negotiated_sleep_hold: true,
                observed_at: 1000,
                expires_at: 31_000,
                battery: None,
            };
            let json = serde_json::to_string(&no_battery).unwrap();
            assert!(json.contains(r#""battery":null"#));
            assert_eq!(serde_json::from_str::<Frame>(&json).unwrap(), no_battery);
            let null_lease = Frame::Result {
                session_reference: 7,
                request_id: 6,
                operation: Operation::Acquire,
                outcome: Outcome::Denied,
                lease_id: None,
            };
            let json = serde_json::to_string(&null_lease).unwrap();
            assert!(json.contains(r#""leaseId":null"#));
            assert_eq!(serde_json::from_str::<Frame>(&json).unwrap(), null_lease);
        }

        #[test]
        fn enums_serialize_to_their_exact_strings() {
            let access = [
                (Access::Allowed, "\"allowed\""),
                (Access::Excluded, "\"excluded\""),
                (Access::Denied, "\"denied\""),
                (Access::Unsupported, "\"unsupported\""),
                (Access::Revoked, "\"revoked\""),
            ];
            for (value, expected) in access {
                assert_eq!(serde_json::to_string(&value).unwrap(), expected);
                assert_eq!(
                    serde_json::from_str::<Access>(expected).unwrap(),
                    value
                );
            }
            let platforms = [
                (HostPlatform::Macos, "\"Macos\""),
                (HostPlatform::Windows, "\"Windows\""),
                (HostPlatform::Linux, "\"Linux\""),
            ];
            for (value, expected) in platforms {
                assert_eq!(serde_json::to_string(&value).unwrap(), expected);
                assert_eq!(
                    serde_json::from_str::<HostPlatform>(expected).unwrap(),
                    value
                );
            }
            let battery = [
                (BatteryState::Battery, "\"battery\""),
                (BatteryState::Charging, "\"charging\""),
                (BatteryState::PluggedIn, "\"pluggedIn\""),
            ];
            for (value, expected) in battery {
                assert_eq!(serde_json::to_string(&value).unwrap(), expected);
                assert_eq!(
                    serde_json::from_str::<BatteryState>(expected).unwrap(),
                    value
                );
            }
            let operations = [
                (Operation::Acquire, "\"acquire\""),
                (Operation::Release, "\"release\""),
            ];
            for (value, expected) in operations {
                assert_eq!(serde_json::to_string(&value).unwrap(), expected);
                assert_eq!(
                    serde_json::from_str::<Operation>(expected).unwrap(),
                    value
                );
            }
            let outcomes = [
                (Outcome::Ok, "\"ok\""),
                (Outcome::Denied, "\"denied\""),
                (Outcome::Unavailable, "\"unavailable\""),
                (Outcome::Unsupported, "\"unsupported\""),
                (Outcome::Stale, "\"stale\""),
                (Outcome::Failed, "\"failed\""),
            ];
            for (value, expected) in outcomes {
                assert_eq!(serde_json::to_string(&value).unwrap(), expected);
                assert_eq!(
                    serde_json::from_str::<Outcome>(expected).unwrap(),
                    value
                );
            }
        }

        #[test]
        fn strict_json_rejects_unknown_fields_bad_kinds_and_bad_shapes() {
            let unknown = r#"{"kind":"acquire","requestId":4,"extra":1}"#;
            assert!(serde_json::from_str::<Frame>(unknown).is_err());
            let bad_kind = r#"{"kind":"withdraw","requestId":4}"#;
            assert!(serde_json::from_str::<Frame>(bad_kind).is_err());
            let missing = r#"{"kind":"release","requestId":5}"#;
            assert!(serde_json::from_str::<Frame>(missing).is_err());
            let bad_enum = r#"{"kind":"status","sessionReference":7,"generation":1,"access":"maybe","hostPlatform":"Macos","negotiatedSleepHold":true,"observedAt":1000,"expiresAt":31000,"battery":null}"#;
            assert!(serde_json::from_str::<Frame>(bad_enum).is_err());
            let bad_battery_field = r#"{"kind":"status","sessionReference":7,"generation":1,"access":"allowed","hostPlatform":"Macos","negotiatedSleepHold":true,"observedAt":1000,"expiresAt":31000,"battery":{"percent":50,"state":"battery","extra":true}}"#;
            assert!(serde_json::from_str::<Frame>(bad_battery_field).is_err());
            let over_range = r#"{"kind":"status","sessionReference":7,"generation":1,"access":"allowed","hostPlatform":"Macos","negotiatedSleepHold":true,"observedAt":1000,"expiresAt":31000,"battery":{"percent":300,"state":"battery"}}"#;
            assert!(serde_json::from_str::<Frame>(over_range).is_err());
            let invalid_percent = r#"{"kind":"status","sessionReference":7,"generation":1,"access":"allowed","hostPlatform":"Macos","negotiatedSleepHold":true,"observedAt":1000,"expiresAt":31000,"battery":{"percent":101,"state":"battery"}}"#;
            let frame: Frame = serde_json::from_str(invalid_percent).unwrap();
            assert!(!frame.valid());
            let wrong_case = r#"{"kind":"status","sessionReference":7,"generation":1,"access":"Allowed","hostPlatform":"Macos","negotiatedSleepHold":true,"observedAt":1000,"expiresAt":31000,"battery":null}"#;
            assert!(serde_json::from_str::<Frame>(wrong_case).is_err());
        }

        #[test]
        fn status_validation_enforces_identity_ttl_and_battery() {
            assert!(status().valid());
            let Frame::Status {
                session_reference,
                generation,
                access,
                host_platform,
                negotiated_sleep_hold,
                observed_at,
                expires_at,
                battery,
            } = status()
            else {
                unreachable!()
            };
            let make = |session_reference, generation, observed_at, expires_at, battery| {
                Frame::Status {
                    session_reference,
                    generation,
                    access,
                    host_platform,
                    negotiated_sleep_hold,
                    observed_at,
                    expires_at,
                    battery,
                }
            };
            assert!(!make(0, generation, observed_at, expires_at, battery).valid());
            assert!(!make(session_reference, 0, observed_at, expires_at, battery).valid());
            assert!(!make(session_reference, generation, 1000, 1000, battery).valid());
            assert!(!make(session_reference, generation, 1000, 999, battery).valid());
            assert!(make(session_reference, generation, 1000, 61_000, battery).valid());
            assert!(!make(session_reference, generation, 1000, 61_001, battery).valid());
            assert!(!make(
                session_reference,
                generation,
                observed_at,
                expires_at,
                Some(Battery {
                    percent: 101,
                    state: BatteryState::Battery,
                })
            )
            .valid());
            assert!(make(session_reference, generation, observed_at, expires_at, None).valid());
        }

        #[test]
        fn result_and_request_validation_enforces_lease_rules() {
            assert!(result_acquire_ok().valid());
            let ok_release = Frame::Result {
                session_reference: 7,
                request_id: 5,
                operation: Operation::Release,
                outcome: Outcome::Ok,
                lease_id: None,
            };
            assert!(ok_release.valid());
            let failed_acquire = Frame::Result {
                session_reference: 7,
                request_id: 8,
                operation: Operation::Acquire,
                outcome: Outcome::Failed,
                lease_id: None,
            };
            assert!(failed_acquire.valid());
            let stale_release = Frame::Result {
                session_reference: 7,
                request_id: 9,
                operation: Operation::Release,
                outcome: Outcome::Stale,
                lease_id: None,
            };
            assert!(stale_release.valid());
            for outcome in [
                Outcome::Denied,
                Outcome::Unavailable,
                Outcome::Unsupported,
                Outcome::Stale,
                Outcome::Failed,
            ] {
                for operation in [Operation::Acquire, Operation::Release] {
                    let base = Frame::Result {
                        session_reference: 7,
                        request_id: 10,
                        operation,
                        outcome,
                        lease_id: None,
                    };
                    assert!(base.valid());
                    let with_lease = Frame::Result {
                        session_reference: 7,
                        request_id: 10,
                        operation,
                        outcome,
                        lease_id: Some("lease-7-1".into()),
                    };
                    assert!(!with_lease.valid());
                }
            }
            let missing_lease = Frame::Result {
                session_reference: 7,
                request_id: 4,
                operation: Operation::Acquire,
                outcome: Outcome::Ok,
                lease_id: None,
            };
            assert!(!missing_lease.valid());
            let empty_lease = Frame::Result {
                session_reference: 7,
                request_id: 4,
                operation: Operation::Acquire,
                outcome: Outcome::Ok,
                lease_id: Some(String::new()),
            };
            assert!(!empty_lease.valid());
            let control_lease = Frame::Result {
                lease_id: Some("lease\n1".into()),
                request_id: 4,
                operation: Operation::Acquire,
                outcome: Outcome::Ok,
                session_reference: 7,
            };
            assert!(!control_lease.valid());
            let max_lease = Frame::Result {
                lease_id: Some("a".repeat(128)),
                request_id: 4,
                operation: Operation::Acquire,
                outcome: Outcome::Ok,
                session_reference: 7,
            };
            assert!(max_lease.valid());
            let too_long = Frame::Result {
                session_reference: 7,
                request_id: 4,
                operation: Operation::Acquire,
                outcome: Outcome::Ok,
                lease_id: Some("a".repeat(129)),
            };
            assert!(!too_long.valid());
            let release_with_lease = Frame::Result {
                session_reference: 7,
                request_id: 5,
                operation: Operation::Release,
                outcome: Outcome::Ok,
                lease_id: Some("lease-7-1".into()),
            };
            assert!(!release_with_lease.valid());
            let zero_request = Frame::Result {
                session_reference: 7,
                request_id: 0,
                operation: Operation::Acquire,
                outcome: Outcome::Ok,
                lease_id: Some("lease-7-1".into()),
            };
            assert!(!zero_request.valid());
            assert!(acquire().valid());
            assert!(!Frame::Acquire { request_id: 0 }.valid());
            assert!(release().valid());
            assert!(!Frame::Release {
                request_id: 0,
                lease_id: "lease-7-1".into(),
            }
            .valid());
            assert!(!Frame::Release {
                request_id: 5,
                lease_id: String::new(),
            }
            .valid());
            assert!(!Frame::Release {
                request_id: 5,
                lease_id: "\u{7f}".into(),
            }
            .valid());
            assert!(Frame::Release {
                request_id: 5,
                lease_id: "a".repeat(128),
            }
            .valid());
            assert!(!Frame::Release {
                request_id: 5,
                lease_id: "a".repeat(129),
            }
            .valid());
        }

        #[test]
        fn host_and_controller_headers_use_direction_subsessions() {
            assert_eq!(EXTENSION_ID, 0);
            assert_eq!(WIRE_VERSION, 1);
            assert_eq!(HOST_SUBSESSION_ID, 0x5057_0002);
            assert_eq!(CONTROLLER_SUBSESSION_ID, 0x5057_0001);
            assert_ne!(HOST_SUBSESSION_ID, 0);
            assert_ne!(CONTROLLER_SUBSESSION_ID, 0);
            assert_eq!(HOST_SUBSESSION_ID % 2, 0);
            assert_eq!(CONTROLLER_SUBSESSION_ID % 2, 1);
            assert_ne!(HOST_SUBSESSION_ID, CONTROLLER_SUBSESSION_ID);

            let status_header = status().host_header();
            assert_eq!(status_header.extension_id, EXTENSION_ID);
            assert_eq!(status_header.kind, EnvelopeKind::Data);
            assert_eq!(status_header.wire_version, WIRE_VERSION);
            assert_eq!(status_header.subsession_id, HOST_SUBSESSION_ID);
            assert_eq!(status_header.envelope_generation, 1);
            assert_eq!(status_header.negotiated, None);
            assert_eq!(status_header.refuse_reason, None);
            let status_payload = host_payload(&status_header).expect("host payload");
            let expected_status = serde_json::to_vec(&status()).unwrap();
            assert_eq!(status_payload, expected_status.as_slice());
            assert_eq!(host_payload(&status_header), Some(status_payload));

            let result_header = result_acquire_ok().host_header();
            assert_eq!(result_header.subsession_id, HOST_SUBSESSION_ID);
            assert!(host_payload(&result_header).is_some());

            let acquire_header = acquire().controller_header();
            assert_eq!(acquire_header.extension_id, EXTENSION_ID);
            assert_eq!(acquire_header.kind, EnvelopeKind::Data);
            assert_eq!(acquire_header.wire_version, WIRE_VERSION);
            assert_eq!(acquire_header.subsession_id, CONTROLLER_SUBSESSION_ID);
            assert_eq!(acquire_header.envelope_generation, 1);
            assert_eq!(acquire_header.negotiated, None);
            assert_eq!(acquire_header.refuse_reason, None);
            let expected_acquire = serde_json::to_vec(&acquire()).unwrap();
            assert_eq!(
                controller_payload(&acquire_header),
                Some(expected_acquire.as_slice())
            );
            let release_header = release().controller_header();
            assert_eq!(release_header.subsession_id, CONTROLLER_SUBSESSION_ID);
            assert!(controller_payload(&release_header).is_some());

            // Data frames travel through the existing bulk envelope variants.
            let host_bulk = rete_proto::session::HostMsg::ModuleBulk(status_header.clone());
            assert_eq!(host_bulk.lane(), SessionLane::Bulk);
            let controller_bulk =
                rete_proto::session::ControllerMsg::ModuleBulk(acquire_header.clone());
            assert_eq!(controller_bulk.lane(), SessionLane::Bulk);
            // Directions do not accept each other's subsession id.
            assert_eq!(controller_payload(&status_header), None);
            assert_eq!(host_payload(&acquire_header), None);
        }

        fn host_mutation_rejected(
            base: &EnvelopeHeader,
            mutate: impl FnOnce(&mut EnvelopeHeader),
        ) {
            let mut header = base.clone();
            mutate(&mut header);
            assert_eq!(host_payload(&header), None);
        }

        fn controller_mutation_rejected(
            base: &EnvelopeHeader,
            mutate: impl FnOnce(&mut EnvelopeHeader),
        ) {
            let mut header = base.clone();
            mutate(&mut header);
            assert_eq!(controller_payload(&header), None);
        }

        #[test]
        fn foreign_and_malformed_headers_are_rejected() {
            let host_header = status().host_header();
            let controller_header = acquire().controller_header();
            host_mutation_rejected(&host_header, |h| h.extension_id = 1012);
            host_mutation_rejected(&host_header, |h| h.kind = EnvelopeKind::Open);
            host_mutation_rejected(&host_header, |h| h.kind = EnvelopeKind::Accept);
            host_mutation_rejected(&host_header, |h| h.kind = EnvelopeKind::Refuse);
            host_mutation_rejected(&host_header, |h| h.kind = EnvelopeKind::Close);
            host_mutation_rejected(&host_header, |h| h.wire_version = WIRE_VERSION + 1);
            host_mutation_rejected(&host_header, |h| {
                h.subsession_id = CONTROLLER_SUBSESSION_ID
            });
            host_mutation_rejected(&host_header, |h| h.subsession_id = 0);
            host_mutation_rejected(&host_header, |h| h.envelope_generation = 0);
            host_mutation_rejected(&host_header, |h| h.envelope_generation = 2);
            host_mutation_rejected(&host_header, |h| {
                h.negotiated = Some(rete_proto::envelope::Negotiated {
                    selected_wire: WIRE_VERSION,
                    read_only: false,
                    expires_in_secs: None,
                    subsession_limit: 1,
                });
            });
            host_mutation_rejected(&host_header, |h| h.refuse_reason = Some(1));
            host_mutation_rejected(&host_header, |h| h.payload = None);
            host_mutation_rejected(&host_header, |h| h.payload = Some(Vec::new()));
            host_mutation_rejected(&host_header, |h| h.payload = Some(vec![0; 4097]));

            controller_mutation_rejected(&controller_header, |h| h.extension_id = 1);
            controller_mutation_rejected(&controller_header, |h| h.kind = EnvelopeKind::Close);
            controller_mutation_rejected(&controller_header, |h| h.wire_version = 0);
            controller_mutation_rejected(&controller_header, |h| {
                h.subsession_id = HOST_SUBSESSION_ID
            });
            controller_mutation_rejected(&controller_header, |h| h.envelope_generation = 2);
            controller_mutation_rejected(&controller_header, |h| {
                h.negotiated = Some(rete_proto::envelope::Negotiated::default());
            });
            controller_mutation_rejected(&controller_header, |h| h.refuse_reason = Some(0));
            controller_mutation_rejected(&controller_header, |h| h.payload = None);
            controller_mutation_rejected(&controller_header, |h| h.payload = Some(Vec::new()));
            controller_mutation_rejected(&controller_header, |h| {
                h.payload = Some(vec![0; 4097])
            });

            // Boundary sizes: one byte and 4096 bytes are accepted.
            let mut tiny = host_header.clone();
            tiny.payload = Some(vec![b'x']);
            assert_eq!(host_payload(&tiny), Some(&[b'x'][..]));
            let mut max = controller_header.clone();
            let payload = vec![b'x'; 4096];
            max.payload = Some(payload.clone());
            assert_eq!(controller_payload(&max), Some(payload.as_slice()));
            let expected = serde_json::to_vec(&status()).unwrap();
            assert_eq!(
                host_payload(&host_header),
                Some(expected.as_slice())
            );
        }
    }
}

#[cfg(feature = "client")]
pub use imp::*;

#[cfg(not(feature = "client"))]
mod imp {
    pub const EXTENSION_ID: u16 = 0;
    pub const WIRE_VERSION: u16 = 1;
    pub const HOST_SUBSESSION_ID: u32 = 0x5057_0002;
    pub const CONTROLLER_SUBSESSION_ID: u32 = 0x5057_0001;
    pub const TTL_MS: u64 = 30_000;
    pub const MAX_TTL_MS: u64 = 60_000;
}

#[cfg(not(feature = "client"))]
pub use imp::*;
