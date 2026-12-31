//! Real host watermark application report carried over SESSION 2's existing
//! `ModuleControl` envelope (extension 1015).
//!
//! The wire message stays inside the existing `HostMsg::ModuleControl` variant;
//! no frozen `HostMsg`/`ControllerMsg` variant or field number changes. Hosts
//! that do not implement watermarks never send it, and controllers ignore it
//! when console support is not compiled.

#[cfg(feature = "client")]
mod imp {
    use rete_proto::envelope::{EnvelopeHeader, EnvelopeKind};
    use serde::{Deserialize, Serialize};

    /// Extension id reserved for the host watermark application report.
    /// 1012 is session chat; 1013/1014 are reserved by RND protocol candidates.
    pub const EXTENSION_ID: u16 = 1015;
    pub const WIRE_VERSION: u16 = 1;
    /// Host-opened subsession id (must be non-zero and even).
    pub const SUBSESSION_ID: u32 = 2;
    /// Maximum accepted age of a report before the UI must treat it as unknown.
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
            observed_at: u64,
            proof: Proof,
        },
        Withdraw {
            display: u32,
            generation: u64,
        },
    }

    impl Frame {
        /// Wrap one JSON payload in the existing control-lane envelope variant.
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
                proof: Proof::EncoderAccepted,
            }
        }

        #[test]
        fn report_roundtrips_through_the_existing_module_control_envelope() {
            let payload = serde_json::to_vec(&report()).unwrap();
            let header = Frame::header_for(payload.clone());
            assert_eq!(header.extension_id, EXTENSION_ID);
            assert_eq!(header.kind, EnvelopeKind::Data);
            assert_eq!(Frame::payload(&header), Some(payload.as_slice()));
            let decoded: Frame = serde_json::from_slice(Frame::payload(&header).unwrap()).unwrap();
            assert_eq!(decoded, report());
            let json: serde_json::Value = serde_json::from_slice(&payload).unwrap();
            assert_eq!(json["kind"], "report");
            assert_eq!(json["sessionReference"], 3);
            assert_eq!(json["observedAt"], 100);
            assert_eq!(json["proof"], "encoderAccepted");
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
            let mut foreign = header;
            foreign.extension_id = 1012;
            assert_eq!(Frame::payload(&foreign), None);
            foreign = Frame::header_for(serde_json::to_vec(&withdraw).unwrap());
            foreign.wire_version = WIRE_VERSION + 1;
            assert_eq!(Frame::payload(&foreign), None);
            foreign = Frame::header_for(serde_json::to_vec(&withdraw).unwrap());
            foreign.subsession_id = 4;
            assert_eq!(Frame::payload(&foreign), None);
            foreign = Frame::header_for(serde_json::to_vec(&withdraw).unwrap());
            foreign.payload = None;
            assert_eq!(Frame::payload(&foreign), None);
            assert_eq!(
                Frame::header_for(vec![0]),
                Frame::header_for(vec![0])
            );
        }
    }
}

#[cfg(feature = "client")]
pub use imp::*;

#[cfg(not(feature = "client"))]
mod imp {
    pub const EXTENSION_ID: u16 = 1015;
    pub const WIRE_VERSION: u16 = 1;
    pub const SUBSESSION_ID: u32 = 2;
    pub const TTL_MS: u64 = 10_000;
}

#[cfg(not(feature = "client"))]
pub use imp::*;
