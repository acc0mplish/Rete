use std::sync::Arc;

use super::{DeviceKind, Gates, Generation, MAX_ABS_MILLIUNITS, Measurement, Rejection, Scope};

pub const AUDIT_CAPACITY: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuditEvent {
    Approved(Scope),
    SampleDelivered(Scope),
    Closed(Scope, Rejection),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Approval {
    Pending,
    Active,
    Revoked,
}

struct Attachment {
    generation: Generation,
    approval: Approval,
}

pub struct SerialPreview {
    scope: Scope,
    gates: Gates,
    attachment: Option<Attachment>,
    audit: Vec<AuditEvent>,
}

impl SerialPreview {
    pub fn new(scope: Scope, gates: Gates) -> Self {
        Self {
            scope,
            gates,
            attachment: None,
            audit: Vec::new(),
        }
    }

    pub fn attach(&mut self, kind: DeviceKind) -> Result<Generation, Rejection> {
        if kind != DeviceKind::SyntheticSerialInstrument {
            return Err(Rejection::UnsupportedDevice(kind));
        }
        self.gates.check()?;
        if self.attachment.is_some() {
            return Err(Rejection::AlreadyAttached);
        }
        let generation = Generation(Arc::new(()));
        self.attachment = Some(Attachment {
            generation: generation.clone(),
            approval: Approval::Pending,
        });
        Ok(generation)
    }

    /// Call only for an explicit user action in the named session and path.
    pub fn approve(&mut self, scope: Scope, generation: &Generation) -> Result<(), Rejection> {
        if scope != self.scope {
            return Err(Rejection::WrongScope);
        }
        match self.attachment(generation)?.approval {
            Approval::Pending => {}
            Approval::Active => return Err(Rejection::AlreadyApproved),
            Approval::Revoked => return Err(Rejection::Revoked),
        }
        self.gates.check()?;
        self.record(AuditEvent::Approved(scope))?;
        self.attachment.as_mut().unwrap().approval = Approval::Active;
        Ok(())
    }

    /// Delivers a single typed reading synchronously. There is no pending sample queue.
    pub fn receive(
        &mut self,
        generation: &Generation,
        sample: Measurement,
    ) -> Result<Measurement, Rejection> {
        match self.attachment(generation)?.approval {
            Approval::Pending => return Err(Rejection::NotApproved),
            Approval::Revoked => return Err(Rejection::Revoked),
            Approval::Active => {}
        }
        self.gates.check()?;
        if sample.milliunits.unsigned_abs() > MAX_ABS_MILLIUNITS {
            return Err(Rejection::InvalidMeasurement);
        }
        self.record(AuditEvent::SampleDelivered(self.scope))?;
        Ok(sample)
    }

    pub fn unplug(&mut self, generation: &Generation) -> Result<(), Rejection> {
        self.attachment(generation)?;
        self.invalidate(Rejection::Disconnected);
        self.attachment = None;
        Ok(())
    }

    pub fn revoke(&mut self, generation: &Generation) -> Result<(), Rejection> {
        self.attachment(generation)?;
        self.invalidate(Rejection::Revoked);
        Ok(())
    }

    pub fn update_gates(&mut self, gates: Gates) {
        self.gates = gates;
        if let Err(reason) = gates.check() {
            self.invalidate(reason);
        }
    }

    /// Drains the bounded audit buffer. Sample values are never stored here.
    pub fn take_audit(&mut self) -> Vec<AuditEvent> {
        std::mem::take(&mut self.audit)
    }

    fn attachment(&self, generation: &Generation) -> Result<&Attachment, Rejection> {
        let attachment = self.attachment.as_ref().ok_or(Rejection::Disconnected)?;
        if !Arc::ptr_eq(&attachment.generation.0, &generation.0) {
            return Err(Rejection::StaleGeneration);
        }
        Ok(attachment)
    }

    fn record(&mut self, event: AuditEvent) -> Result<(), Rejection> {
        // Reserve one slot for an unconditional close, even under audit backpressure.
        if self.audit.len() >= AUDIT_CAPACITY - 1 {
            return Err(Rejection::AuditUnavailable);
        }
        self.audit.push(event);
        Ok(())
    }

    fn invalidate(&mut self, reason: Rejection) {
        if let Some(attachment) = &mut self.attachment {
            if attachment.approval == Approval::Active {
                self.audit.push(AuditEvent::Closed(self.scope, reason));
            }
            attachment.approval = Approval::Revoked;
        }
    }
}
