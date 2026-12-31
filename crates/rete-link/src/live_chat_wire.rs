//! Session chat wire adapter over the SESSION 2 envelope module 1012.
//!
//! Available in every build; the real implementation is compiled only for
//! `session2` + `console` builds without `profile-agent`, and is additionally
//! gated at runtime by `RETE_SESSION_CHAT=1`. Disabled builds expose stubs
//! whose methods always return `None`.

#[cfg(all(feature = "session2", feature = "console", not(feature = "profile-agent")))]
mod imp {
    use crate::envelope::{
        AcceptConstraints, DropPolicy, EnqueueOutcome, EnvelopeEndpoint, EnvelopeLane, EnvelopeSide,
        FrameOutcome, ModuleFrame, ModuleProtocol, SubsessionState, encode_outbound_message,
    };
    use rete_proto::envelope::{EnvelopeHeader, EnvelopeKind, Negotiated};

    const EXTENSION_ID: u16 = 1012;
    const WIRE_VERSION: u16 = 1;
    const PROTOCOL_MAX_FRAME: u32 = 16_384;
    const PROTOCOL_QUEUE_BYTES: u32 = 65_536;
    const MAX_FRAME: usize = 3072;
    const MAX_TEXT: usize = 1024;

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Side {
        Host,
        Controller,
    }

    impl Side {
        fn envelope(self) -> EnvelopeSide {
            match self {
                Self::Host => EnvelopeSide::Host,
                Self::Controller => EnvelopeSide::Controller,
            }
        }
    }

    #[derive(Clone, Copy, PartialEq, Eq, Debug)]
    enum Phase {
        Idle,
        Invited,
        Accepted,
        Active,
        Closed,
    }

    enum Frame {
        Invite { epoch: String },
        Accept { epoch: String },
        Ready { epoch: String },
        Text { epoch: String, seq: u64 },
        Close { epoch: String },
    }

    impl Frame {
        fn epoch(&self) -> &str {
            match self {
                Self::Invite { epoch }
                | Self::Accept { epoch }
                | Self::Ready { epoch }
                | Self::Text { epoch, .. }
                | Self::Close { epoch } => epoch,
            }
        }
    }

    /// Per-transport session chat wire. One instance per active transport.
    pub struct ChatWire {
        side: Side,
        enabled: bool,
        endpoint: EnvelopeEndpoint,
        phase: Phase,
        clean_close: bool,
        used_epochs: Vec<String>,
        epoch: String,
        subsession_id: u32,
        last_out_seq: u64,
        last_in_seq: u64,
    }

    impl ChatWire {
        /// Host-side chat wire (opens the 1012 subsession).
        pub fn host() -> Self {
            Self::new(Side::Host, env_enabled())
        }

        /// Controller-side chat wire (accepts the 1012 subsession).
        pub fn controller() -> Self {
            Self::new(Side::Controller, env_enabled())
        }

        fn new(side: Side, enabled: bool) -> Self {
            let endpoint = EnvelopeEndpoint::new(side.envelope(), vec![protocol()]);
            Self {
                side,
                enabled,
                endpoint,
                phase: Phase::Idle,
                clean_close: false,
                used_epochs: Vec::new(),
                epoch: String::new(),
                subsession_id: 0,
                last_out_seq: 0,
                last_in_seq: 0,
            }
        }

        fn terminal_closed(&self) -> bool {
            self.phase == Phase::Closed && !self.clean_close
        }

        /// Encodes an outgoing chat JSON frame into an envelope header.
        pub fn outgoing(&mut self, frame: &str) -> Option<EnvelopeHeader> {
            if !self.enabled || self.terminal_closed() {
                return None;
            }
            let parsed = parse_frame(frame)?;
            match parsed {
                Frame::Invite { epoch } => self.send_invite(&epoch),
                Frame::Accept { epoch } => self.send_accept(&epoch),
                Frame::Ready { epoch } => self.send_ready(frame, &epoch),
                Frame::Text { epoch, seq } => self.send_text(frame, &epoch, seq),
                Frame::Close { epoch } => self.send_close(&epoch),
            }
        }

        /// Validates an incoming envelope header and returns the chat JSON.
        pub fn incoming(&mut self, header: EnvelopeHeader) -> Option<String> {
            if !self.enabled || self.terminal_closed() {
                return None;
            }
            if header.extension_id != EXTENSION_ID {
                return None;
            }
            match header.kind {
                EnvelopeKind::Open => self.receive_open(header),
                EnvelopeKind::Accept => self.receive_accept(header),
                EnvelopeKind::Data => self.receive_data(header),
                EnvelopeKind::Close => self.receive_close(header),
                EnvelopeKind::Refuse => None,
            }
        }

        fn send_invite(&mut self, epoch: &str) -> Option<EnvelopeHeader> {
            if self.side != Side::Host
                || !(self.phase == Phase::Idle || (self.phase == Phase::Closed && self.clean_close))
            {
                return None;
            }
            if self.used_epochs.iter().any(|used| used.as_str() == epoch) {
                return None;
            }
            let params = encode_open_params(epoch);
            let sent = match self.endpoint.send_open(EXTENSION_ID, &params) {
                Ok(sent) => sent,
                Err(_) => {
                    self.drain();
                    return None;
                }
            };
            let header = sent.header;
            self.epoch = epoch.to_owned();
            self.used_epochs.push(epoch.to_owned());
            self.subsession_id = sent.subsession_id;
            self.phase = Phase::Invited;
            self.clean_close = false;
            self.last_out_seq = 0;
            self.last_in_seq = 0;
            self.drain();
            Some(header)
        }

        fn send_accept(&mut self, epoch: &str) -> Option<EnvelopeHeader> {
            if self.side != Side::Controller
                || self.phase != Phase::Invited
                || self.epoch != epoch
            {
                return None;
            }
            let constraints = AcceptConstraints {
                read_only: false,
                expires_in_secs: None,
                subsession_limit: 1,
            };
            match self.endpoint.send_accept(self.subsession_id, constraints) {
                Ok(header) => {
                    self.phase = Phase::Accepted;
                    self.drain();
                    Some(header)
                }
                Err(_) => {
                    self.drain();
                    self.fail_closed_if_endpoint_closed();
                    None
                }
            }
        }

        fn send_ready(&mut self, frame: &str, epoch: &str) -> Option<EnvelopeHeader> {
            if self.side != Side::Host
                || self.phase != Phase::Accepted
                || self.epoch != epoch
            {
                return None;
            }
            if !self.endpoint_active() {
                self.fail_closed_if_endpoint_closed();
                return None;
            }
            let header = self.send_data_header(frame.as_bytes().to_vec())?;
            self.phase = Phase::Active;
            Some(header)
        }

        fn send_text(&mut self, frame: &str, epoch: &str, seq: u64) -> Option<EnvelopeHeader> {
            if self.phase != Phase::Active || self.epoch != epoch {
                return None;
            }
            if !self.endpoint_active() {
                self.fail_closed_if_endpoint_closed();
                return None;
            }
            if seq <= self.last_out_seq {
                return None;
            }
            let header = self.send_data_header(frame.as_bytes().to_vec())?;
            self.last_out_seq = seq;
            Some(header)
        }

        fn send_close(&mut self, epoch: &str) -> Option<EnvelopeHeader> {
            if self.epoch != epoch {
                return None;
            }
            if !matches!(self.phase, Phase::Invited | Phase::Accepted | Phase::Active) {
                return None;
            }
            match self.endpoint.send_close(self.subsession_id, None) {
                Ok(header) => {
                    self.phase = Phase::Closed;
                    self.clean_close = true;
                    self.drain();
                    Some(header)
                }
                Err(_) => {
                    self.drain();
                    self.fail_closed_if_endpoint_closed();
                    None
                }
            }
        }

        fn send_data_header(&mut self, payload: Vec<u8>) -> Option<EnvelopeHeader> {
            if payload.len() > MAX_FRAME {
                return None;
            }
            let header = EnvelopeHeader {
                extension_id: EXTENSION_ID,
                kind: EnvelopeKind::Data,
                wire_version: WIRE_VERSION,
                subsession_id: self.subsession_id,
                envelope_generation: 1,
                negotiated: None,
                refuse_reason: None,
                payload: Some(payload),
            };
            let frame = ModuleFrame::new(self.side.envelope(), header.clone());
            let outcome = self.endpoint.queues_mut().enqueue_control_forced(frame);
            self.drain();
            match outcome {
                EnqueueOutcome::Enqueued => Some(header),
                _ => None,
            }
        }

        fn receive_open(&mut self, header: EnvelopeHeader) -> Option<String> {
            if self.side != Side::Controller
                || !(self.phase == Phase::Idle || (self.phase == Phase::Closed && self.clean_close))
            {
                return None;
            }
            let subsession_id = header.subsession_id;
            if header.kind != EnvelopeKind::Open
                || header.wire_version != WIRE_VERSION
                || header.envelope_generation != 1
                || header.negotiated.is_some()
                || header.refuse_reason.is_some()
                || subsession_id == 0
                || subsession_id % 2 != 0
            {
                return None;
            }
            if self.endpoint.subsession(subsession_id).is_some() {
                return None;
            }
            let epoch = parse_open_payload(header.payload.as_deref())?;
            if self
                .used_epochs
                .iter()
                .any(|used| used.as_str() == epoch.as_str())
            {
                return None;
            }
            let outcome = self.receive_control(&header);
            match outcome {
                FrameOutcome::Opened {
                    subsession_id: opened,
                } if opened == subsession_id => {
                    self.epoch = epoch.clone();
                    self.used_epochs.push(epoch);
                    self.subsession_id = subsession_id;
                    self.phase = Phase::Invited;
                    self.clean_close = false;
                    self.last_out_seq = 0;
                    self.last_in_seq = 0;
                    Some(frame_json("invite", &self.epoch))
                }
                _ => {
                    self.fail_closed_if_endpoint_closed();
                    None
                }
            }
        }

        fn receive_accept(&mut self, header: EnvelopeHeader) -> Option<String> {
            if self.side != Side::Host || self.phase != Phase::Invited {
                return None;
            }
            let expected_negotiated = Negotiated {
                selected_wire: WIRE_VERSION,
                read_only: false,
                expires_in_secs: None,
                subsession_limit: 1,
            };
            if header.kind != EnvelopeKind::Accept
                || header.wire_version != WIRE_VERSION
                || header.subsession_id != self.subsession_id
                || header.envelope_generation != 1
                || header.negotiated != Some(expected_negotiated)
                || header.refuse_reason.is_some()
                || header.payload.is_some()
            {
                return None;
            }
            let outcome = self.receive_control(&header);
            match outcome {
                FrameOutcome::Accepted {
                    subsession_id,
                    selected_wire,
                    ..
                } if subsession_id == self.subsession_id && selected_wire == WIRE_VERSION => {
                    self.phase = Phase::Accepted;
                    Some(frame_json("accept", &self.epoch))
                }
                _ => {
                    self.fail_closed_if_endpoint_closed();
                    None
                }
            }
        }

        fn receive_data(&mut self, header: EnvelopeHeader) -> Option<String> {
            let subsession_id = self.subsession_id;
            if subsession_id == 0
                || header.kind != EnvelopeKind::Data
                || header.wire_version != WIRE_VERSION
                || header.subsession_id != subsession_id
                || header.envelope_generation != 1
                || header.negotiated.is_some()
                || header.refuse_reason.is_some()
            {
                return None;
            }
            if self.endpoint.subsession_state(subsession_id) != Some(SubsessionState::Active) {
                self.fail_closed_if_endpoint_closed();
                return None;
            }
            let bytes = header.payload.as_deref()?;
            if bytes.len() > MAX_FRAME {
                return None;
            }
            let raw = std::str::from_utf8(bytes).ok()?;
            let parsed = parse_frame(raw)?;
            if parsed.epoch() != self.epoch {
                return None;
            }
            match (self.side, self.phase) {
                (Side::Controller, Phase::Accepted) => match parsed {
                    Frame::Ready { .. } => {
                        self.phase = Phase::Active;
                        Some(raw.to_owned())
                    }
                    _ => None,
                },
                (_, Phase::Active) => match parsed {
                    Frame::Text { seq, .. } => {
                        if seq <= self.last_in_seq {
                            return None;
                        }
                        self.last_in_seq = seq;
                        Some(raw.to_owned())
                    }
                    _ => None,
                },
                _ => None,
            }
        }

        fn receive_close(&mut self, header: EnvelopeHeader) -> Option<String> {
            let subsession_id = self.subsession_id;
            if subsession_id == 0
                || !matches!(self.phase, Phase::Invited | Phase::Accepted | Phase::Active)
            {
                return None;
            }
            if header.kind != EnvelopeKind::Close
                || header.wire_version != WIRE_VERSION
                || header.subsession_id != subsession_id
                || header.envelope_generation != 1
                || header.negotiated.is_some()
                || header.refuse_reason.is_some()
                || header.payload.is_some()
            {
                return None;
            }
            let outcome = self.receive_control(&header);
            match outcome {
                FrameOutcome::Closed {
                    subsession_id: closed,
                    ..
                } if closed == subsession_id => {
                    self.phase = Phase::Closed;
                    self.clean_close = true;
                    Some(frame_json("close", &self.epoch))
                }
                _ => {
                    self.fail_closed_if_endpoint_closed();
                    None
                }
            }
        }

        fn receive_control(&mut self, header: &EnvelopeHeader) -> FrameOutcome {
            let bytes = encode_outbound_message(self.side.envelope().peer(), header);
            let result = self.endpoint.receive_cbor(&bytes);
            self.drain();
            result.outcome
        }

        fn endpoint_active(&self) -> bool {
            self.subsession_id != 0
                && self.endpoint.subsession_state(self.subsession_id) == Some(SubsessionState::Active)
        }

        fn fail_closed_if_endpoint_closed(&mut self) {
            if self.phase == Phase::Closed && self.clean_close {
                return;
            }
            if self.subsession_id != 0
                && self.endpoint.subsession_state(self.subsession_id)
                    == Some(SubsessionState::Closed)
            {
                self.phase = Phase::Closed;
                self.clean_close = false;
            }
        }

        fn drain(&mut self) {
            let _ = self.endpoint.drain_outbound();
        }
    }

    fn protocol() -> ModuleProtocol {
        ModuleProtocol::new(
            EXTENSION_ID,
            &[EnvelopeLane::Control],
            PROTOCOL_MAX_FRAME,
            PROTOCOL_QUEUE_BYTES,
            DropPolicy::Never,
            1,
        )
        .with_wire(WIRE_VERSION, WIRE_VERSION, WIRE_VERSION)
    }

    fn env_enabled() -> bool {
        std::env::var("RETE_SESSION_CHAT").as_deref() == Ok("1")
    }

    fn valid_epoch(epoch: &str) -> bool {
        epoch.len() == 32
            && epoch
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    }

    fn encode_open_params(epoch: &str) -> Vec<u8> {
        let mut params = Vec::with_capacity(37);
        params.extend_from_slice(&[0xa1, 0x61, b'0', 0x78, 0x20]);
        params.extend_from_slice(epoch.as_bytes());
        params
    }

    fn parse_open_payload(payload: Option<&[u8]>) -> Option<String> {
        let bytes = payload?;
        if bytes.len() != 37
            || bytes[0] != 0xa1
            || bytes[1] != 0x61
            || bytes[2] != b'0'
            || bytes[3] != 0x78
            || bytes[4] != 0x20
        {
            return None;
        }
        let epoch = std::str::from_utf8(&bytes[5..]).ok()?;
        if !valid_epoch(epoch) {
            return None;
        }
        Some(epoch.to_owned())
    }

    fn parse_frame(frame: &str) -> Option<Frame> {
        if frame.len() > MAX_FRAME {
            return None;
        }
        let value: serde_json::Value = serde_json::from_str(frame).ok()?;
        let object = value.as_object()?;
        let kind = object.get("kind")?.as_str()?;
        match kind {
            "invite" | "accept" | "ready" | "close" => {
                if object.len() != 2 {
                    return None;
                }
                let epoch = object.get("epoch")?.as_str()?;
                if !valid_epoch(epoch) {
                    return None;
                }
                let epoch = epoch.to_owned();
                Some(match kind {
                    "invite" => Frame::Invite { epoch },
                    "accept" => Frame::Accept { epoch },
                    "ready" => Frame::Ready { epoch },
                    "close" => Frame::Close { epoch },
                    _ => return None,
                })
            }
            "text" => {
                if object.len() != 4 {
                    return None;
                }
                let epoch = object.get("epoch")?.as_str()?;
                if !valid_epoch(epoch) {
                    return None;
                }
                let seq = object.get("seq")?.as_u64()?;
                if seq == 0 {
                    return None;
                }
                let text = object.get("text")?.as_str()?;
                if text.len() > MAX_TEXT {
                    return None;
                }
                Some(Frame::Text {
                    epoch: epoch.to_owned(),
                    seq,
                })
            }
            _ => None,
        }
    }

    fn frame_json(kind: &str, epoch: &str) -> String {
        format!("{{\"kind\":\"{kind}\",\"epoch\":\"{epoch}\"}}")
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        const EPOCH: &str = "0123456789abcdef0123456789abcdef";

        fn pair() -> (ChatWire, ChatWire) {
            (ChatWire::new(Side::Host, true), ChatWire::new(Side::Controller, true))
        }

        #[test]
        fn roundtrip_invite_accept_ready_text_duplicate_close() {
            let (mut host, mut controller) = pair();
            let invite = format!("{{\"kind\":\"invite\",\"epoch\":\"{EPOCH}\"}}");
            let open = host.outgoing(&invite).expect("invite queued");
            assert_eq!(open.kind, EnvelopeKind::Open);
            assert_eq!(open.extension_id, EXTENSION_ID);
            assert_eq!(controller.incoming(open.clone()).as_deref(), Some(invite.as_str()));
            assert_eq!(controller.incoming(open), None);

            let accept = format!("{{\"kind\":\"accept\",\"epoch\":\"{EPOCH}\"}}");
            let accept_header = controller.outgoing(&accept).expect("accept queued");
            assert_eq!(accept_header.kind, EnvelopeKind::Accept);
            assert_eq!(host.incoming(accept_header.clone()).as_deref(), Some(accept.as_str()));
            assert_eq!(host.incoming(accept_header), None);

            let ready = format!("{{\"kind\":\"ready\",\"epoch\":\"{EPOCH}\"}}");
            let ready_header = host.outgoing(&ready).expect("ready queued");
            assert_eq!(ready_header.kind, EnvelopeKind::Data);
            assert_eq!(controller.incoming(ready_header.clone()), Some(ready.clone()));
            assert_eq!(controller.incoming(ready_header), None);

            let text1 = format!(
                "{{\"kind\":\"text\",\"epoch\":\"{EPOCH}\",\"seq\":1,\"text\":\"héllo 안녕 😀\"}}"
            );
            let text_header = host.outgoing(&text1).expect("text queued");
            assert_eq!(text_header.kind, EnvelopeKind::Data);
            assert_eq!(controller.incoming(text_header.clone()), Some(text1.clone()));
            assert_eq!(controller.incoming(text_header), None);
            assert_eq!(host.outgoing(&text1), None);

            let reply = format!(
                "{{\"kind\":\"text\",\"epoch\":\"{EPOCH}\",\"seq\":1,\"text\":\"답변\"}}"
            );
            let reply_header = controller.outgoing(&reply).expect("reply queued");
            assert_eq!(host.incoming(reply_header.clone()), Some(reply.clone()));
            assert_eq!(host.incoming(reply_header), None);

            let text2 = format!(
                "{{\"kind\":\"text\",\"epoch\":\"{EPOCH}\",\"seq\":2,\"text\":\"next\"}}"
            );
            let text2_header = host.outgoing(&text2).expect("second text queued");
            assert_eq!(controller.incoming(text2_header), Some(text2));

            let close = format!("{{\"kind\":\"close\",\"epoch\":\"{EPOCH}\"}}");
            let close_header = host.outgoing(&close).expect("close queued");
            assert_eq!(close_header.kind, EnvelopeKind::Close);
            assert_eq!(controller.incoming(close_header.clone()).as_deref(), Some(close.as_str()));
            assert_eq!(controller.incoming(close_header), None);
            assert_eq!(controller.outgoing(&close), None);
        }

        #[test]
        fn disabled_stub_returns_none_without_env_mutation() {
            let invite = format!("{{\"kind\":\"invite\",\"epoch\":\"{EPOCH}\"}}");
            let mut host = ChatWire::new(Side::Host, false);
            assert_eq!(host.outgoing(&invite), None);

            let mut real_host = ChatWire::new(Side::Host, true);
            let open = real_host.outgoing(&invite).expect("real invite queued");
            let mut controller = ChatWire::new(Side::Controller, false);
            assert_eq!(controller.incoming(open), None);
            let accept = format!("{{\"kind\":\"accept\",\"epoch\":\"{EPOCH}\"}}");
            assert_eq!(controller.outgoing(&accept), None);
        }

        #[test]
        fn clean_close_rejects_stale_frames_and_allows_new_epoch_seq1() {
            const SECOND_EPOCH: &str = "fedcba9876543210fedcba9876543210";
            let (mut host, mut controller) = pair();

            let invite1 = format!("{{\"kind\":\"invite\",\"epoch\":\"{EPOCH}\"}}");
            let open1 = host.outgoing(&invite1).expect("first invite queued");
            let first_id = open1.subsession_id;
            assert_eq!(
                controller.incoming(open1.clone()).as_deref(),
                Some(invite1.as_str())
            );

            let accept1 = format!("{{\"kind\":\"accept\",\"epoch\":\"{EPOCH}\"}}");
            let accept1_header = controller.outgoing(&accept1).expect("first accept queued");
            assert_eq!(
                host.incoming(accept1_header).as_deref(),
                Some(accept1.as_str())
            );

            let ready1 = format!("{{\"kind\":\"ready\",\"epoch\":\"{EPOCH}\"}}");
            let ready1_header = host.outgoing(&ready1).expect("first ready queued");
            assert_eq!(controller.incoming(ready1_header), Some(ready1));

            let text1 = format!(
                "{{\"kind\":\"text\",\"epoch\":\"{EPOCH}\",\"seq\":1,\"text\":\"old epoch\"}}"
            );
            let text1_header = host.outgoing(&text1).expect("first text queued");
            assert_eq!(controller.incoming(text1_header.clone()), Some(text1));

            let close1 = format!("{{\"kind\":\"close\",\"epoch\":\"{EPOCH}\"}}");
            let close1_header = host.outgoing(&close1).expect("first close queued");
            assert_eq!(
                controller.incoming(close1_header.clone()).as_deref(),
                Some(close1.as_str())
            );
            assert_eq!(host.phase, Phase::Closed);
            assert_eq!(controller.phase, Phase::Closed);
            assert!(host.clean_close);
            assert!(controller.clean_close);

            // Delayed duplicate invite/message and a reused old epoch are stale.
            assert_eq!(controller.incoming(open1.clone()), None);
            assert_eq!(controller.incoming(text1_header.clone()), None);
            assert_eq!(controller.incoming(close1_header), None);
            assert_eq!(host.outgoing(&invite1), None);
            assert_eq!(controller.phase, Phase::Closed);
            assert!(controller.clean_close);

            let invite2 = format!("{{\"kind\":\"invite\",\"epoch\":\"{SECOND_EPOCH}\"}}");
            let open2 = host.outgoing(&invite2).expect("second invite queued");
            assert_ne!(open2.subsession_id, first_id);
            assert_eq!(
                controller.incoming(open2.clone()).as_deref(),
                Some(invite2.as_str())
            );
            assert_eq!(controller.incoming(open2), None);
            assert_eq!(controller.incoming(open1.clone()), None);

            let accept2 = format!("{{\"kind\":\"accept\",\"epoch\":\"{SECOND_EPOCH}\"}}");
            let accept2_header = controller.outgoing(&accept2).expect("second accept queued");
            assert_eq!(
                host.incoming(accept2_header).as_deref(),
                Some(accept2.as_str())
            );

            let ready2 = format!("{{\"kind\":\"ready\",\"epoch\":\"{SECOND_EPOCH}\"}}");
            let ready2_header = host.outgoing(&ready2).expect("second ready queued");
            assert_eq!(controller.incoming(ready2_header), Some(ready2));

            assert_eq!(controller.incoming(text1_header.clone()), None);

            let text2 = format!(
                "{{\"kind\":\"text\",\"epoch\":\"{SECOND_EPOCH}\",\"seq\":1,\"text\":\"new epoch\"}}"
            );
            let text2_header = host.outgoing(&text2).expect("second epoch seq1 queued");
            assert_eq!(controller.incoming(text2_header), Some(text2));

            let reply = format!(
                "{{\"kind\":\"text\",\"epoch\":\"{SECOND_EPOCH}\",\"seq\":1,\"text\":\"reply\"}}"
            );
            let reply_header = controller.outgoing(&reply).expect("reply seq1 queued");
            assert_eq!(host.incoming(reply_header), Some(reply));
            assert_eq!(controller.incoming(open1), None);
        }

        #[test]
        fn error_closed_remains_fail_closed() {
            let (mut host, mut controller) = pair();
            let invite = format!("{{\"kind\":\"invite\",\"epoch\":\"{EPOCH}\"}}");
            let open = host.outgoing(&invite).expect("invite queued");
            assert_eq!(
                controller.incoming(open).as_deref(),
                Some(invite.as_str())
            );
            let accept = format!("{{\"kind\":\"accept\",\"epoch\":\"{EPOCH}\"}}");
            let accept_header = controller.outgoing(&accept).expect("accept queued");

            let subsession_id = host.subsession_id;
            host.endpoint
                .send_close(subsession_id, None)
                .expect("endpoint closed");
            host.drain();

            assert_eq!(host.incoming(accept_header), None);
            assert_eq!(host.phase, Phase::Closed);
            assert!(!host.clean_close);

            let second = format!(
                "{{\"kind\":\"invite\",\"epoch\":\"fedcba9876543210fedcba9876543210\"}}"
            );
            assert_eq!(host.outgoing(&second), None);
        }

        #[test]
        fn rejects_wrong_epoch_phase_and_bad_text() {
            let (mut host, mut controller) = pair();
            let wrong = "ffffffffffffffffffffffffffffffff";
            let invite = format!("{{\"kind\":\"invite\",\"epoch\":\"{EPOCH}\"}}");
            let open = host.outgoing(&invite).expect("invite queued");
            assert_eq!(controller.incoming(open).as_deref(), Some(invite.as_str()));

            let wrong_accept = format!("{{\"kind\":\"accept\",\"epoch\":\"{wrong}\"}}");
            assert_eq!(controller.outgoing(&wrong_accept), None);

            let accept = format!("{{\"kind\":\"accept\",\"epoch\":\"{EPOCH}\"}}");
            let accept_header = controller.outgoing(&accept).expect("accept queued");
            assert_eq!(host.incoming(accept_header).as_deref(), Some(accept.as_str()));

            let too_long = "x".repeat(MAX_TEXT + 1);
            let text_before_ready = format!(
                "{{\"kind\":\"text\",\"epoch\":\"{EPOCH}\",\"seq\":1,\"text\":\"{too_long}\"}}"
            );
            assert_eq!(host.outgoing(&text_before_ready), None);

            let ready = format!("{{\"kind\":\"ready\",\"epoch\":\"{EPOCH}\"}}");
            let ready_header = host.outgoing(&ready).expect("ready queued");
            assert_eq!(controller.incoming(ready_header), Some(ready));

            let oversized = format!(
                "{{\"kind\":\"text\",\"epoch\":\"{EPOCH}\",\"seq\":1,\"text\":\"{too_long}\"}}"
            );
            assert_eq!(host.outgoing(&oversized), None);

            let text = format!(
                "{{\"kind\":\"text\",\"epoch\":\"{EPOCH}\",\"seq\":1,\"text\":\"ok\"}}"
            );
            let text_header = host.outgoing(&text).expect("text queued");
            assert_eq!(controller.incoming(text_header), Some(text));
        }
    }
}

#[cfg(not(all(feature = "session2", feature = "console", not(feature = "profile-agent"))))]
mod imp {
    /// Disabled chat wire stub.
    pub struct ChatWire;

    impl ChatWire {
        /// Host-side stub.
        pub fn host() -> Self {
            Self
        }

        /// Controller-side stub.
        pub fn controller() -> Self {
            Self
        }

        /// Disabled stub.
        pub fn outgoing(&mut self, _frame: &str) -> Option<rete_proto::envelope::EnvelopeHeader> {
            None
        }

        /// Disabled stub.
        pub fn incoming(
            &mut self,
            _header: rete_proto::envelope::EnvelopeHeader,
        ) -> Option<String> {
            None
        }
    }
}

pub use imp::ChatWire;
