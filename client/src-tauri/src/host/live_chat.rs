//! Opt-in text-only desktop session chat. The host is the authority: it
//! invites, accepts the controller's explicit accept, sends ready, relays
//! sequenced text, and clears everything when a session ends.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use rete_link::live_chat_wire::ChatWire;
use rete_proto::envelope::EnvelopeHeader;
use rete_proto::session::HostMsg;

const MAX_FRAME_BYTES: usize = 3072;
const MAX_TEXT_BYTES: usize = 1024;
const MAX_HISTORY: usize = 100;
const MAX_USED_EPOCHS: usize = 64;
const RATE_CAPACITY: u32 = 20;
const RATE_INTERVAL: Duration = Duration::from_millis(50);
const EPOCH_BYTES: usize = 16;
const EPOCH_HEX_LEN: usize = 32;
const HEX: &[u8; 16] = b"0123456789abcdef";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Frame {
    Invite { epoch: String },
    Accept { epoch: String },
    Ready { epoch: String },
    Close { epoch: String },
    Text {
        epoch: String,
        seq: u64,
        text: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Idle,
    Waiting,
    Active,
}

impl Phase {
    fn as_str(self) -> &'static str {
        match self {
            Phase::Idle => "idle",
            Phase::Waiting => "waiting",
            Phase::Active => "active",
        }
    }
}

struct ChatMessage {
    local: bool,
    text: String,
}

struct RateLimit {
    tokens: u32,
    last: Instant,
}

impl RateLimit {
    fn full(now: Instant) -> Self {
        Self {
            tokens: RATE_CAPACITY,
            last: now,
        }
    }

    fn reset(&mut self, now: Instant) {
        self.tokens = RATE_CAPACITY;
        self.last = now;
    }

    fn allow(&mut self, now: Instant) -> bool {
        let elapsed = now.saturating_duration_since(self.last);
        let steps = elapsed.as_nanos() / RATE_INTERVAL.as_nanos();
        if steps > 0 {
            let added = steps.min(u128::from(RATE_CAPACITY)) as u32;
            self.tokens = self.tokens.saturating_add(added).min(RATE_CAPACITY);
            self.last = now;
        }
        if self.tokens > 0 {
            self.tokens -= 1;
            true
        } else {
            false
        }
    }
}

struct Inner {
    id: u64,
    out: rete_link::host::Outbox,
    wire: ChatWire,
    phase: Phase,
    epoch: Option<String>,
    messages: VecDeque<ChatMessage>,
    next_in: u64,
    next_out: u64,
    in_rate: RateLimit,
    out_rate: RateLimit,
    used_epochs: VecDeque<String>,
}

impl Inner {
    fn new(id: u64, out: rete_link::host::Outbox) -> Self {
        let now = Instant::now();
        Self {
            id,
            out,
            wire: ChatWire::host(),
            phase: Phase::Idle,
            epoch: None,
            messages: VecDeque::new(),
            next_in: 0,
            next_out: 0,
            in_rate: RateLimit::full(now),
            out_rate: RateLimit::full(now),
            used_epochs: VecDeque::new(),
        }
    }

    fn reset(&mut self, now: Instant) {
        self.phase = Phase::Idle;
        self.epoch = None;
        self.messages.clear();
        self.next_in = 0;
        self.next_out = 0;
        self.in_rate.reset(now);
        self.out_rate.reset(now);
    }

    fn view(&self) -> Value {
        let messages: Vec<Value> = self
            .messages
            .iter()
            .map(|message| {
                json!({
                    "local": message.local,
                    "text": message.text,
                })
            })
            .collect();
        json!({
            "state": self.phase.as_str(),
            "epoch": self.epoch.as_deref(),
            "messages": messages,
        })
    }

    fn push(&mut self, message: ChatMessage) {
        if self.messages.len() >= MAX_HISTORY {
            self.messages.pop_front();
        }
        self.messages.push_back(message);
    }

    fn handle_command(
        &mut self,
        action: &str,
        epoch: Option<&str>,
        text: Option<&str>,
        now: Instant,
    ) -> Result<Value, String> {
        match action {
            "read" => Ok(self.view()),
            "invite" => self.invite(now),
            "send" => self.send_text(epoch, text, now),
            "close" => self.close(epoch, now),
            _ => Err("unknown action".to_string()),
        }
    }

    fn invite(&mut self, now: Instant) -> Result<Value, String> {
        if self.phase != Phase::Idle {
            return Err("not idle".to_string());
        }
        let epoch = fresh_epoch(&mut self.used_epochs);
        let frame = Frame::Invite {
            epoch: epoch.clone(),
        };
        let encoded = encode_frame(&frame).map_err(|_| "frame too large".to_string())?;
        self.reset(now);
        if self.send_encoded(encoded).is_err() {
            self.reset(now);
            return Err("send failed".to_string());
        }
        self.phase = Phase::Waiting;
        self.epoch = Some(epoch);
        Ok(self.view())
    }

    fn send_text(
        &mut self,
        epoch: Option<&str>,
        text: Option<&str>,
        now: Instant,
    ) -> Result<Value, String> {
        if self.phase != Phase::Active {
            return Err("not active".to_string());
        }
        let Some(current) = self.epoch.as_deref() else {
            return Err("not active".to_string());
        };
        if epoch != Some(current) {
            return Err("epoch mismatch".to_string());
        }
        let Some(clean) = text.and_then(clean_text) else {
            return Err("invalid text".to_string());
        };
        let seq = self.next_out + 1;
        let frame = Frame::Text {
            epoch: current.to_string(),
            seq,
            text: clean.clone(),
        };
        let encoded = encode_frame(&frame).map_err(|_| "message too large".to_string())?;
        if !self.out_rate.allow(now) {
            return Err("rate limited".to_string());
        }
        if self.send_encoded(encoded).is_err() {
            self.reset(now);
            return Err("send failed".to_string());
        }
        self.next_out = seq;
        self.push(ChatMessage {
            local: true,
            text: clean,
        });
        Ok(self.view())
    }

    fn close(&mut self, epoch: Option<&str>, now: Instant) -> Result<Value, String> {
        let Some(current) = self.epoch.as_deref() else {
            return Err("not active".to_string());
        };
        if epoch != Some(current) {
            return Err("epoch mismatch".to_string());
        }
        let frame = Frame::Close {
            epoch: current.to_string(),
        };
        let _ = self.send_frame(&frame);
        self.reset(now);
        Ok(self.view())
    }

    fn send_encoded(&mut self, frame: String) -> Result<(), ()> {
        let header = self.wire.outgoing(&frame).ok_or(())?;
        self.out
            .send(&HostMsg::ModuleControl(header))
            .map_err(|_| ())
    }

    fn send_frame(&mut self, frame: &Frame) -> Result<(), ()> {
        let encoded = encode_frame(frame)?;
        self.send_encoded(encoded)
    }

    fn receive_header(&mut self, header: EnvelopeHeader, now: Instant) {
        if let Some(frame) = self.wire.incoming(header) {
            self.handle_frame(&frame, now);
        }
    }

    fn handle_frame(&mut self, raw: &str, now: Instant) {
        if raw.is_empty() || raw.len() > MAX_FRAME_BYTES {
            return;
        }
        let frame: Frame = match serde_json::from_str(raw) {
            Ok(frame) => frame,
            Err(_) => return,
        };
        match frame {
            Frame::Accept { epoch } => self.on_accept(&epoch, now),
            Frame::Text { epoch, seq, text } => self.on_text(&epoch, seq, &text, now),
            Frame::Close { epoch } => self.on_close(&epoch, now),
            Frame::Invite { .. } | Frame::Ready { .. } => {}
        }
    }

    fn on_accept(&mut self, epoch: &str, now: Instant) {
        if self.phase != Phase::Waiting || !valid_epoch(epoch) {
            return;
        }
        if self.epoch.as_deref() != Some(epoch) {
            return;
        }
        let frame = Frame::Ready {
            epoch: epoch.to_string(),
        };
        let encoded = match encode_frame(&frame) {
            Ok(encoded) => encoded,
            Err(()) => {
                self.reset(now);
                return;
            }
        };
        if self.send_encoded(encoded).is_err() {
            self.reset(now);
            return;
        }
        self.phase = Phase::Active;
        self.next_in = 0;
        self.next_out = 0;
        self.in_rate.reset(now);
        self.out_rate.reset(now);
    }

    fn on_text(&mut self, epoch: &str, seq: u64, text: &str, now: Instant) {
        if self.phase != Phase::Active || !valid_epoch(epoch) {
            return;
        }
        let Some(current) = self.epoch.as_deref() else {
            return;
        };
        if epoch != current {
            return;
        }
        let Some(clean) = clean_text(text) else {
            return;
        };
        if self.next_in.checked_add(1) != Some(seq) {
            return;
        }
        self.next_in = seq;
        if !self.in_rate.allow(now) {
            return;
        }
        self.push(ChatMessage {
            local: false,
            text: clean,
        });
    }

    fn on_close(&mut self, epoch: &str, now: Instant) {
        if self.phase == Phase::Idle || !valid_epoch(epoch) {
            return;
        }
        if self.epoch.as_deref() == Some(epoch) {
            self.reset(now);
        }
    }
}

fn enabled() -> bool {
    cfg!(all(feature = "session2", not(feature = "profile-agent")))
        && std::env::var("RETE_SESSION_CHAT").ok().as_deref() == Some("1")
}

fn valid_epoch(epoch: &str) -> bool {
    epoch.len() == EPOCH_HEX_LEN
        && epoch
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn fresh_epoch(used: &mut VecDeque<String>) -> String {
    use rand::RngCore;
    let mut rng = rand::rng();
    loop {
        let mut raw = [0u8; EPOCH_BYTES];
        rng.fill_bytes(&mut raw);
        let mut epoch = String::with_capacity(EPOCH_HEX_LEN);
        for byte in raw {
            epoch.push(HEX[(byte >> 4) as usize] as char);
            epoch.push(HEX[(byte & 0x0f) as usize] as char);
        }
        if !used.iter().any(|seen| seen == &epoch) {
            if used.len() >= MAX_USED_EPOCHS {
                used.pop_front();
            }
            used.push_back(epoch.clone());
            return epoch;
        }
    }
}

fn clean_text(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_TEXT_BYTES {
        return None;
    }
    Some(trimmed.to_string())
}

fn encode_frame(frame: &Frame) -> Result<String, ()> {
    let encoded = serde_json::to_string(frame).map_err(|_| ())?;
    if encoded.len() > MAX_FRAME_BYTES {
        return Err(());
    }
    Ok(encoded)
}

fn idle_view() -> Value {
    json!({
        "state": "idle",
        "epoch": null,
        "messages": [],
    })
}

type Registry = Mutex<HashMap<u64, Weak<Mutex<Inner>>>>;

static SESSIONS: OnceLock<Registry> = OnceLock::new();

fn sessions() -> &'static Registry {
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock_inner(inner: &Arc<Mutex<Inner>>) -> MutexGuard<'_, Inner> {
    inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn lock_sessions() -> MutexGuard<'static, HashMap<u64, Weak<Mutex<Inner>>>> {
    sessions()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn register(inner: &Arc<Mutex<Inner>>) {
    let id = lock_inner(inner).id;
    let mut map = lock_sessions();
    map.retain(|_, weak| weak.upgrade().is_some());
    map.insert(id, Arc::downgrade(inner));
}

fn unregister(inner: &Arc<Mutex<Inner>>) {
    let id = lock_inner(inner).id;
    let own = Arc::downgrade(inner);
    let mut map = lock_sessions();
    if map.get(&id).is_some_and(|weak| Weak::ptr_eq(weak, &own)) {
        map.remove(&id);
    }
}

fn lookup(id: u64) -> Option<Arc<Mutex<Inner>>> {
    let map = lock_sessions();
    map.get(&id).and_then(Weak::upgrade)
}

pub(crate) struct LiveChat {
    inner: Arc<Mutex<Inner>>,
    enabled: bool,
}

impl LiveChat {
    pub(crate) fn new(id: u64, out: rete_link::host::Outbox) -> Self {
        let active = enabled();
        let inner = Arc::new(Mutex::new(Inner::new(id, out)));
        if active {
            register(&inner);
        }
        Self {
            inner,
            enabled: active,
        }
    }

    pub(crate) fn receive(&self, header: EnvelopeHeader) {
        if !self.enabled || !enabled() {
            return;
        }
        let mut inner = lock_inner(&self.inner);
        inner.receive_header(header, Instant::now());
    }

    pub(crate) fn revoke(&self) {
        {
            let mut inner = lock_inner(&self.inner);
            inner.reset(Instant::now());
        }
        unregister(&self.inner);
    }

    pub(crate) fn command(
        session_id: &str,
        action: &str,
        epoch: Option<&str>,
        text: Option<&str>,
    ) -> Result<Value, String> {
        if !enabled() {
            return Err("disabled".to_string());
        }
        let id: u64 = session_id
            .parse()
            .map_err(|_| "invalid session".to_string())?;
        let Some(inner) = lookup(id) else {
            return Ok(idle_view());
        };
        let mut inner = lock_inner(&inner);
        inner.handle_command(action, epoch, text, Instant::now())
    }
}

impl Drop for LiveChat {
    fn drop(&mut self) {
        unregister(&self.inner);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_guard() -> MutexGuard<'static, ()> {
        static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| Mutex::new(()))
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn wire_enabled() -> bool {
        enabled()
    }

    macro_rules! next_control {
        ($rx:expr, $controller:expr) => {{
            let bytes = $rx.try_recv().expect("expected a session chat frame");
            let message = rete_proto::framing::decode_known(
                &bytes[rete_proto::framing::PREFIX..],
            )
            .expect("decode host message");
            match message {
                HostMsg::ModuleControl(header) => {
                    let frame = $controller
                        .incoming(header)
                        .expect("decode session chat wire frame");
                    serde_json::from_str::<Frame>(&frame).expect("decode session chat frame")
                }
                _ => panic!("unexpected host message"),
            }
        }};
    }

    fn send_controller(inner: &mut Inner, frame: &Frame, now: Instant) {
        inner.handle_frame(&serde_json::to_string(frame).unwrap(), now);
    }

    fn send_controller_wire(
        inner: &mut Inner,
        controller: &mut ChatWire,
        frame: &Frame,
        now: Instant,
    ) {
        let json = serde_json::to_string(frame).unwrap();
        let header = controller
            .outgoing(&json)
            .expect("controller wire encodes frame");
        inner.receive_header(header, now);
    }

    #[test]
    fn handshake_and_text_transitions() {
        let _guard = test_guard();
        if !wire_enabled() {
            return;
        }
        let (out, mut control, _bulk) = rete_link::host::queue::channel();
        let mut controller = ChatWire::controller();
        let mut inner = Inner::new(1, out);
        let now = Instant::now();

        // Incoming frames are inert while idle.
        send_controller(
            &mut inner,
            &Frame::Accept {
                epoch: "0".repeat(32),
            },
            now,
        );
        assert!(control.try_recv().is_none());

        let waiting = inner.handle_command("invite", None, None, now).unwrap();
        let epoch1 = waiting["epoch"].as_str().unwrap().to_string();
        assert_eq!(waiting["state"], "waiting");
        assert!(valid_epoch(&epoch1));
        match next_control!(control, controller) {
            Frame::Invite { epoch } => assert_eq!(epoch, epoch1),
            other => panic!("{other:?}"),
        }

        // No text before the controller accepts and the host sends ready.
        assert_eq!(
            inner.handle_command("send", Some(&epoch1), Some("hi"), now),
            Err("not active".to_string())
        );
        // Duplicate invite is rejected and does not emit another epoch.
        assert!(inner.handle_command("invite", None, None, now).is_err());
        assert!(control.try_recv().is_none());

        send_controller_wire(
            &mut inner,
            &mut controller,
            &Frame::Accept {
                epoch: epoch1.clone(),
            },
            now,
        );
        match next_control!(control, controller) {
            Frame::Ready { epoch } => assert_eq!(epoch, epoch1),
            other => panic!("{other:?}"),
        }
        assert_eq!(inner.view()["state"], "active");

        // Controller -> host text is trimmed and starts at seq 1.
        send_controller(
            &mut inner,
            &Frame::Text {
                epoch: epoch1.clone(),
                seq: 1,
                text: "  hello  ".to_string(),
            },
            now,
        );
        assert_eq!(
            inner.view()["messages"],
            json!([{ "local": false, "text": "hello" }])
        );

        // Duplicate and gap frames are ignored; seq 2 is still accepted next.
        send_controller(
            &mut inner,
            &Frame::Text {
                epoch: epoch1.clone(),
                seq: 1,
                text: "dup".to_string(),
            },
            now,
        );
        send_controller(
            &mut inner,
            &Frame::Text {
                epoch: epoch1.clone(),
                seq: 3,
                text: "gap".to_string(),
            },
            now,
        );
        send_controller(
            &mut inner,
            &Frame::Text {
                epoch: epoch1.clone(),
                seq: 2,
                text: "second".to_string(),
            },
            now,
        );
        assert_eq!(inner.view()["messages"].as_array().unwrap().len(), 2);

        // Host -> controller text has its own sequence starting at 1.
        let active = inner
            .handle_command("send", Some(&epoch1), Some("  reply  "), now)
            .unwrap();
        assert_eq!(
            active["messages"][2],
            json!({ "local": true, "text": "reply" })
        );
        match next_control!(control, controller) {
            Frame::Text { epoch, seq, text } => {
                assert_eq!(epoch, epoch1);
                assert_eq!(seq, 1);
                assert_eq!(text, "reply");
            }
            other => panic!("{other:?}"),
        }

        // Duplicate accept in active state is ignored.
        send_controller(
            &mut inner,
            &Frame::Accept {
                epoch: epoch1.clone(),
            },
            now,
        );
        assert!(control.try_recv().is_none());

        // Controller close clears history and returns to idle.
        send_controller_wire(
            &mut inner,
            &mut controller,
            &Frame::Close {
                epoch: epoch1.clone(),
            },
            now,
        );
        assert_eq!(
            inner.view(),
            json!({"state": "idle", "epoch": null, "messages": []})
        );

        // A new invitation gets a fresh epoch and no old history.
        let waiting2 = inner.handle_command("invite", None, None, now).unwrap();
        let epoch2 = waiting2["epoch"].as_str().unwrap().to_string();
        assert_ne!(epoch1, epoch2);
        assert_eq!(waiting2["messages"], json!([]));
        let _ = next_control!(control, controller);

        // Stale frames for the old epoch are ignored while waiting.
        send_controller(
            &mut inner,
            &Frame::Close {
                epoch: epoch1.clone(),
            },
            now,
        );
        send_controller(
            &mut inner,
            &Frame::Text {
                epoch: epoch1.clone(),
                seq: 1,
                text: "stale".to_string(),
            },
            now,
        );
        send_controller(
            &mut inner,
            &Frame::Accept {
                epoch: epoch1,
            },
            now,
        );
        assert!(control.try_recv().is_none());
        assert_eq!(inner.view()["state"], "waiting");
        assert_eq!(inner.view()["epoch"].as_str(), Some(epoch2.as_str()));
    }

    #[test]
    fn strict_frames_and_limits() {
        let _guard = test_guard();
        if !wire_enabled() {
            return;
        }
        let (out, mut control, _bulk) = rete_link::host::queue::channel();
        let mut controller = ChatWire::controller();
        let mut inner = Inner::new(2, out);
        let now = Instant::now();
        let epoch = inner
            .handle_command("invite", None, None, now)
            .unwrap()["epoch"]
            .as_str()
            .unwrap()
            .to_string();
        let _ = next_control!(control, controller);

        // Extra fields are rejected by deny_unknown_fields.
        let extra = format!(r#"{{"kind":"accept","epoch":"{epoch}","extra":true}}"#);
        inner.handle_frame(&extra, now);
        assert!(control.try_recv().is_none());
        // Wrong epoch, malformed epoch, and oversized frame are ignored.
        send_controller(
            &mut inner,
            &Frame::Accept {
                epoch: "a".repeat(32),
            },
            now,
        );
        inner.handle_frame(r#"{"kind":"accept","epoch":"not-hex"}"#, now);
        let huge = format!(
            r#"{{"kind":"accept","epoch":"{epoch}","pad":"{}"}}"#,
            "x".repeat(MAX_FRAME_BYTES)
        );
        inner.handle_frame(&huge, now);
        assert!(control.try_recv().is_none());
        assert_eq!(inner.view()["state"], "waiting");

        send_controller_wire(
            &mut inner,
            &mut controller,
            &Frame::Accept {
                epoch: epoch.clone(),
            },
            now,
        );
        let _ = next_control!(control, controller);
        assert_eq!(inner.view()["state"], "active");

        // Empty/whitespace and over-1024-byte text are rejected.
        send_controller(
            &mut inner,
            &Frame::Text {
                epoch: epoch.clone(),
                seq: 1,
                text: "   ".to_string(),
            },
            now,
        );
        let too_long = "é".repeat(513); // 1026 UTF-8 bytes
        send_controller(
            &mut inner,
            &Frame::Text {
                epoch: epoch.clone(),
                seq: 1,
                text: too_long,
            },
            now,
        );
        assert_eq!(inner.view()["messages"], json!([]));
        let long_ok = "é".repeat(512); // 1024 UTF-8 bytes
        send_controller(
            &mut inner,
            &Frame::Text {
                epoch: epoch.clone(),
                seq: 1,
                text: long_ok.clone(),
            },
            now,
        );
        assert_eq!(
            inner.view()["messages"][0]["text"].as_str(),
            Some(long_ok.as_str())
        );

        // Extra fields, seq 0, and unknown kinds are ignored.
        let extra_text = format!(
            r#"{{"kind":"text","epoch":"{epoch}","seq":2,"text":"nope","extra":1}}"#
        );
        inner.handle_frame(&extra_text, now);
        let zero_seq = format!(
            r#"{{"kind":"text","epoch":"{epoch}","seq":0,"text":"zero"}}"#
        );
        inner.handle_frame(&zero_seq, now);
        inner.handle_frame("not json", now);
        assert_eq!(inner.view()["messages"].as_array().unwrap().len(), 1);
        send_controller(
            &mut inner,
            &Frame::Text {
                epoch: epoch.clone(),
                seq: 2,
                text: "ok".to_string(),
            },
            now,
        );
        assert_eq!(inner.view()["messages"].as_array().unwrap().len(), 2);

        // Host command validation; errors never include the text.
        let wrong = "b".repeat(32);
        assert_eq!(
            inner.handle_command("send", Some(&wrong), Some("x"), now),
            Err("epoch mismatch".to_string())
        );
        assert_eq!(
            inner.handle_command("send", None, Some("x"), now),
            Err("epoch mismatch".to_string())
        );
        assert_eq!(
            inner.handle_command("send", Some(&epoch), Some("   "), now),
            Err("invalid text".to_string())
        );
        let oversized = "x".repeat(MAX_TEXT_BYTES + 1);
        assert_eq!(
            inner.handle_command("send", Some(&epoch), Some(&oversized), now),
            Err("invalid text".to_string())
        );
        let escaped = "\u{1}".repeat(MAX_TEXT_BYTES);
        assert_eq!(
            inner.handle_command("send", Some(&epoch), Some(&escaped), now),
            Err("message too large".to_string())
        );
        assert_eq!(inner.view()["messages"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn history_is_capped_and_sends_are_rate_limited() {
        let _guard = test_guard();
        if !wire_enabled() {
            return;
        }
        let (out, mut control, _bulk) = rete_link::host::queue::channel();
        let mut controller = ChatWire::controller();
        let mut inner = Inner::new(3, out);
        let now = Instant::now();
        let epoch = inner
            .handle_command("invite", None, None, now)
            .unwrap()["epoch"]
            .as_str()
            .unwrap()
            .to_string();
        let _ = next_control!(control, controller);
        send_controller_wire(
            &mut inner,
            &mut controller,
            &Frame::Accept {
                epoch: epoch.clone(),
            },
            now,
        );
        let _ = next_control!(control, controller);

        for index in 0..RATE_CAPACITY {
            let message = format!("m{index}");
            let view = inner
                .handle_command("send", Some(&epoch), Some(&message), now)
                .unwrap();
            assert_eq!(
                view["messages"].as_array().unwrap().len(),
                (index + 1) as usize
            );
        }
        assert_eq!(
            inner.handle_command("send", Some(&epoch), Some("blocked"), now),
            Err("rate limited".to_string())
        );

        // Refill two tokens after 100ms; the failed send did not consume seq.
        let later = now + RATE_INTERVAL * 2;
        assert!(inner
            .handle_command("send", Some(&epoch), Some("next"), later)
            .is_ok());
        assert!(inner
            .handle_command("send", Some(&epoch), Some("next2"), later)
            .is_ok());
        assert_eq!(
            inner.handle_command("send", Some(&epoch), Some("blocked2"), later),
            Err("rate limited".to_string())
        );

        let mut last_seq = 0;
        while let Some(bytes) = control.try_recv() {
            let message = rete_proto::framing::decode_known(
                &bytes[rete_proto::framing::PREFIX..],
            )
            .unwrap();
            if let HostMsg::ModuleControl(header) = message {
                if let Some(frame) = controller.incoming(header) {
                    if let Ok(Frame::Text { seq, .. }) = serde_json::from_str::<Frame>(&frame) {
                        last_seq = seq;
                    }
                }
            }
        }
        assert_eq!(last_seq, u64::from(RATE_CAPACITY) + 2);

        for index in 0..150 {
            inner.push(ChatMessage {
                local: false,
                text: format!("cap{index}"),
            });
        }
        let messages = inner.view()["messages"].as_array().unwrap().clone();
        assert_eq!(messages.len(), MAX_HISTORY);
        let first = format!("cap{}", 150 - MAX_HISTORY);
        assert_eq!(messages[0]["text"].as_str(), Some(first.as_str()));
        let last = format!("cap{}", 150 - 1);
        assert_eq!(
            messages[MAX_HISTORY - 1]["text"].as_str(),
            Some(last.as_str())
        );
    }

    #[test]
    fn close_requires_matching_epoch_and_ends_session() {
        let _guard = test_guard();
        if !wire_enabled() {
            return;
        }
        let (out, mut control, _bulk) = rete_link::host::queue::channel();
        let mut controller = ChatWire::controller();
        let mut inner = Inner::new(4, out);
        let now = Instant::now();
        assert_eq!(
            inner.handle_command("close", None, None, now),
            Err("not active".to_string())
        );

        let epoch = inner
            .handle_command("invite", None, None, now)
            .unwrap()["epoch"]
            .as_str()
            .unwrap()
            .to_string();
        let _ = next_control!(control, controller);
        let wrong = "c".repeat(32);
        assert_eq!(
            inner.handle_command("close", Some(&wrong), None, now),
            Err("epoch mismatch".to_string())
        );
        assert_eq!(
            inner.handle_command("close", None, None, now),
            Err("epoch mismatch".to_string())
        );
        assert_eq!(
            inner.handle_command("send", Some(&epoch), Some("early"), now),
            Err("not active".to_string())
        );

        // Host close cancels a waiting invitation.
        let closed = inner.handle_command("close", Some(&epoch), None, now).unwrap();
        assert_eq!(
            closed,
            json!({"state": "idle", "epoch": null, "messages": []})
        );
        match next_control!(control, controller) {
            Frame::Close {
                epoch: closed_epoch,
            } => assert_eq!(closed_epoch, epoch),
            other => panic!("{other:?}"),
        }

        // A new invitation uses a new epoch; the old one no longer works.
        let epoch2 = inner
            .handle_command("invite", None, None, now)
            .unwrap()["epoch"]
            .as_str()
            .unwrap()
            .to_string();
        assert_ne!(epoch, epoch2);
        let _ = next_control!(control, controller);
        assert_eq!(
            inner.handle_command("send", Some(&epoch), Some("late"), now),
            Err("not active".to_string())
        );
        assert_eq!(
            inner.handle_command("send", Some(&epoch2), Some("late"), now),
            Err("not active".to_string())
        );
    }

    #[test]
    fn registry_removes_only_its_own_entry() {
        let _guard = test_guard();
        let id = 0x51_7a_00_01;
        let (out1, _c1, _b1) = rete_link::host::queue::channel();
        let first = Arc::new(Mutex::new(Inner::new(id, out1)));
        register(&first);
        assert!(lookup(id).is_some());

        // Replacing the same id must not let the old owner remove the new entry.
        let (out2, _c2, _b2) = rete_link::host::queue::channel();
        let second = Arc::new(Mutex::new(Inner::new(id, out2)));
        register(&second);
        unregister(&first);
        assert!(lookup(id).is_some());
        unregister(&second);
        assert!(lookup(id).is_none());
    }
}
