use super::super::session::MicProtection;
use super::{ControllerMsg, ControllerReceiver, ExclusiveModuleArbiter, Express};
use std::collections::VecDeque;
use std::sync::Arc;

type Reader = Arc<dyn Fn() -> MicProtection + Send + Sync>;

#[derive(Default)]
pub(super) struct MicIngress {
    reader: Option<Reader>,
    arbiter: Option<Arc<ExclusiveModuleArbiter>>,
    queue: VecDeque<MicReceipt>,
    closed: bool,
}

pub(crate) type MicReceipt = (MicProtection, Option<MicArrival>);

pub(crate) struct MicArrival {
    pub(crate) arbiter: Arc<ExclusiveModuleArbiter>,
    pub(crate) session_id: u64,
    pub(crate) seq: u64,
}

impl Drop for MicArrival {
    fn drop(&mut self) {
        self.arbiter.resolve_arrival(self.seq);
    }
}

impl ControllerReceiver {
    pub(crate) fn set_mic_protection_reader(&self, reader: Option<Reader>) {
        let mut ingress = self.express.mic_ingress.lock().unwrap();
        if ingress.reader.is_none() && reader.is_some() {
            // No live control proof existed for requests received before setup.
            for receipt in &mut ingress.queue {
                *receipt = (MicProtection::NoControl, None);
            }
        }
        ingress.reader = reader;
    }
}

impl Express {
    pub(crate) fn set_exclusive_arbiter(&self, arbiter: Arc<ExclusiveModuleArbiter>) {
        self.mic_ingress.lock().unwrap().arbiter = Some(arbiter);
    }

    pub(crate) fn received_control(&self, session_id: u64, msg: &ControllerMsg) {
        if matches!(msg, ControllerMsg::Mic { enabled: true }) {
            self.note_mic_arrival(session_id);
        }
        self.heard();
    }

    // One entry per enable, even before platform setup or without an arbiter.
    // A missing reader can only authorize Plain at dispatch.
    fn note_mic_arrival(&self, session_id: u64) {
        let mut ingress = self.mic_ingress.lock().unwrap();
        if ingress.closed {
            return;
        }
        let proof = ingress
            .reader
            .as_ref()
            .map_or(MicProtection::Plain, |read| read());
        let ticket = ingress.arbiter.as_ref().map(|arbiter| MicArrival {
            arbiter: arbiter.clone(),
            session_id,
            seq: arbiter.note_arrival("media.mic", session_id),
        });
        // Ineligible arrivals retain their FIFO slot without delaying other sessions.
        let ticket = ticket.filter(|_| {
            matches!(proof, MicProtection::Plain | MicProtection::Protected(_))
        });
        ingress.queue.push_back((proof, ticket));
    }

    pub(super) fn take_mic_arrival(&self) -> Option<MicReceipt> {
        self.mic_ingress.lock().unwrap().queue.pop_front()
    }

    pub(super) fn resolve_pending_mic_arrivals(&self) {
        let mut ingress = self.mic_ingress.lock().unwrap();
        ingress.closed = true;
        ingress.queue.clear();
        ingress.reader = None;
    }
}
