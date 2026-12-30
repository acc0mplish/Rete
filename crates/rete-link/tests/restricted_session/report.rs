use serde::Serialize;
use std::time::Instant;

pub(crate) const MAX_PACKET: usize = 32 * 1024;
const MAX_MICROS: u128 = 120_000_000;

#[derive(Clone, Copy)]
pub(crate) enum Carrier {
    Tls443,
    Quic,
}

impl Carrier {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Tls443 => "tls443",
            Self::Quic => "quic",
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    carrier: &'static str,
    schema_version: u8,
    only_loopback: bool,
    udp: &'static str,
    corpus_sha256: String,
    generations: [Generation; 4],
    #[serde(skip_serializing_if = "Option::is_none")]
    presentation: Option<&'static str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Generation {
    pub(crate) generation: u8,
    pub(crate) connect_us: u64,
    pub(crate) handshake_us: u64,
    pub(crate) handshake_bytes: [usize; 3],
    pub(crate) rounds: [Round; 2],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Round {
    pub(crate) side: u16,
    pub(crate) screen_bytes: usize,
    pub(crate) input_bytes: usize,
    pub(crate) elapsed_us: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Loss {
    pub(crate) generation: u8,
    pub(crate) connect_us: u64,
    pub(crate) handshake_us: u64,
    pub(crate) handshake_bytes: [usize; 3],
    pub(crate) side: u16,
    pub(crate) declared_bytes: usize,
    pub(crate) partial_bytes: usize,
    pub(crate) completed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryReport {
    carrier: &'static str,
    schema_version: u8,
    only_loopback: bool,
    udp: &'static str,
    corpus_sha256: String,
    loss: Loss,
    reconnect: Generation,
    stale_rejected: bool,
    partial_rejected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    presentation: Option<&'static str>,
}

pub(crate) fn elapsed_us(start: Instant) -> u64 {
    let elapsed = Instant::now().checked_duration_since(start).expect("monotonic clock regressed");
    let micros = elapsed.as_nanos().div_ceil(1_000);
    assert!((1..=MAX_MICROS).contains(&micros), "timing out of report range");
    micros as u64
}

pub(crate) fn emit(
    carrier: Carrier,
    udp: &'static str,
    corpus_sha256: String,
    generations: [Generation; 4],
    isolated: bool,
) {
    let report = Report {
        carrier: carrier.name(),
        schema_version: if isolated { 3 } else { 2 },
        only_loopback: true,
        udp,
        corpus_sha256,
        generations,
        presentation: isolated.then_some("xvfb-quadrants-v1"),
    };
    let marker = if isolated { "RETE_SESSION_VIEW_REPORT" } else { "RETE_SESSION_LAB_REPORT" };
    println!(
        "\n{marker} {}",
        serde_json::to_string(&report).expect("cannot serialize session report")
    );
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn emit_recovery(
    carrier: Carrier,
    udp: &'static str,
    corpus_sha256: String,
    loss: Loss,
    reconnect: Generation,
    stale_rejected: bool,
    partial_rejected: bool,
    isolated: bool,
) {
    let report = RecoveryReport {
        carrier: carrier.name(),
        schema_version: 1,
        only_loopback: true,
        udp,
        corpus_sha256,
        loss,
        reconnect,
        stale_rejected,
        partial_rejected,
        presentation: isolated.then_some("xvfb-quadrants-v1"),
    };
    println!(
        "\nRETE_SESSION_RECOVERY_REPORT {}",
        serde_json::to_string(&report).expect("cannot serialize recovery report")
    );
}
