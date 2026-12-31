//! Real host watermark application report carried over SESSION 2's existing
//! `ModuleBulk` envelope with the core-owned extension id 0.
//!
//! PRD-410 says watermark does not get its own session extension number. The
//! frozen PRD-2 allocation table has no free row for it and must not be edited,
//! so this message uses the same core-owned `extension_id = 0` convention as
//! host-issued capture approval notices (no module owns them). Report frames
//! are `EnvelopeKind::Data` on `ModuleBulk` so the bulk-lane kind rule holds;
//! the host-opened subsession id is a fixed high even value that does not
//! collide with session chat's sequential low ids. The controller decodes these
//! idempotent, generation-ordered report frames directly without an
//! Open/Accept subsession handshake.

#[cfg(feature = "client")]
mod imp {
    use rete_proto::envelope::{EnvelopeHeader, EnvelopeKind};
    use serde::{Deserialize, Serialize};

    /// Core-owned extension id (no module owns watermark; PRD-410 assigns it
    /// no session extension number). 1012-1014 are reserved for RND modules.
    pub const EXTENSION_ID: u16 = 0;
    pub const WIRE_VERSION: u16 = 1;
    /// Host-opened subsession id (non-zero and even). The high value avoids
    /// colliding with session chat's sequential host-opened ids starting at 2.
    pub const SUBSESSION_ID: u32 = 0x574D_0002;
    /// Maximum accepted lifetime of a report before the UI treats it as unknown.
    pub const TTL_MS: u64 = 10_000;

    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub enum Proof {
        EncoderAccepted,
    }

    /// Host's real encoder acceptance report for one display.
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(
        tag = "kind",
        rename_all = "camelCase",
        rename_all_fields = "camelCase",
        deny_unknown_fields
    )]
    pub enum Frame {
        Report {
            organization: u64,
            session_reference: u64,
            display: u32,
            generation: u64,
            frame: u64,
            trace: u64,
            applied: bool,
            /// Host wall-clock observation time (host timestamp, never compared
            /// against controller/browser clocks).
            observed_at: u64,
            /// Host wall-clock expiry (`observed_at + host TTL`).
            expires_at: u64,
            proof: Proof,
        },
        Withdraw {
            display: u32,
            generation: u64,
        },
    }

    impl Frame {
        /// Wrap one JSON payload in the existing bulk-lane envelope variant.
        pub fn header_for(payload: Vec<u8>) -> EnvelopeHeader {
            EnvelopeHeader {
                extension_id: EXTENSION_ID,
                kind: EnvelopeKind::Data,
                wire_version: WIRE_VERSION,
                subsession_id: SUBSESSION_ID,
                envelope_generation: 1,
                negotiated: None,
                refuse_reason: None,
                payload: Some(payload),
            }
        }

        /// Validate an incoming envelope header and return its JSON payload.
        pub fn payload(header: &EnvelopeHeader) -> Option<&[u8]> {
            if header.extension_id != EXTENSION_ID
                || header.kind != EnvelopeKind::Data
                || header.wire_version != WIRE_VERSION
                || header.subsession_id != SUBSESSION_ID
                || header.envelope_generation != 1
                || header.negotiated.is_some()
                || header.refuse_reason.is_some()
            {
                return None;
            }
            header.payload.as_deref()
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn report() -> Frame {
            Frame::Report {
                organization: 1,
                session_reference: 3,
                display: 2,
                generation: 4,
                frame: 5,
                trace: 12,
                applied: true,
                observed_at: 100,
                expires_at: 10_100,
                proof: Proof::EncoderAccepted,
            }
        }

        #[test]
        fn report_roundtrips_through_the_core_owned_bulk_envelope() {
            let payload = serde_json::to_vec(&report()).unwrap();
            let header = Frame::header_for(payload.clone());
            assert_eq!(header.extension_id, 0);
            assert_eq!(header.extension_id, EXTENSION_ID);
            assert_eq!(header.kind, EnvelopeKind::Data);
            assert_ne!(header.subsession_id, 0);
            assert_eq!(header.subsession_id % 2, 0);
            assert_ne!(header.subsession_id, 2, "must not collide with session chat");
            assert_eq!(Frame::payload(&header), Some(payload.as_slice()));
            let decoded: Frame = serde_json::from_slice(Frame::payload(&header).unwrap()).unwrap();
            assert_eq!(decoded, report());
            let json: serde_json::Value = serde_json::from_slice(&payload).unwrap();
            assert_eq!(json["kind"], "report");
            assert_eq!(json["sessionReference"], 3);
            assert_eq!(json["observedAt"], 100);
            assert_eq!(json["expiresAt"], 10_100);
            assert_eq!(json["proof"], "encoderAccepted");
            // Data frames travel through the existing bulk envelope variant.
            let bulk = rete_proto::session::HostMsg::ModuleBulk(header.clone());
            assert_eq!(bulk.lane(), rete_proto::SessionLane::Bulk);
        }

        #[test]
        fn withdraw_and_foreign_headers_are_handled_strictly() {
            let withdraw = Frame::Withdraw {
                display: 1,
                generation: 7,
            };
            let payload = serde_json::to_vec(&withdraw).unwrap();
            let header = Frame::header_for(payload);
            assert_eq!(
                serde_json::from_slice::<Frame>(Frame::payload(&header).unwrap()).unwrap(),
                withdraw
            );
            let mut foreign = header.clone();
            foreign.extension_id = 1012;
            assert_eq!(Frame::payload(&foreign), None);
            foreign = header.clone();
            foreign.wire_version = WIRE_VERSION + 1;
            assert_eq!(Frame::payload(&foreign), None);
            foreign = header.clone();
            foreign.subsession_id = 2;
            assert_eq!(Frame::payload(&foreign), None);
            foreign = header.clone();
            foreign.payload = None;
            assert_eq!(Frame::payload(&foreign), None);
            assert_eq!(header, Frame::header_for(serde_json::to_vec(&withdraw).unwrap()));
        }
    }
}

#[cfg(feature = "client")]
pub use imp::*;

#[cfg(not(feature = "client"))]
mod imp {
    pub const EXTENSION_ID: u16 = 0;
    pub const WIRE_VERSION: u16 = 1;
    pub const SUBSESSION_ID: u32 = 0x574D_0002;
    pub const TTL_MS: u64 = 10_000;
}

#[cfg(not(feature = "client"))]
pub use imp::*;
