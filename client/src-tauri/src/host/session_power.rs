//! Remote session power bridge for one desktop session.
//!
//! The controller can ask the host for a temporary sleep hold and reads the
//! host's live battery status over SESSION 2 `ModuleBulk` envelopes. The host
//! owns the lease state: it only grants a hold after an explicit request while
//! the session is allowed to hold the computer awake, and releases it when the
//! mode changes, the session ends, or the controller explicitly releases it.

use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::Result;
use rete_link::host::Outbox;
use rete_link::power_wire::{self, Access, Frame, HostPlatform, Operation, Outcome};
#[cfg(any(windows, target_os = "macos"))]
use rete_link::power_wire::BatteryState;
use rete_proto::envelope::EnvelopeHeader;
use rete_proto::session::HostMsg;

#[cfg(any(windows, target_os = "macos"))]
use super::power::session_hold::{
    Access as HostAccess, Availability, Binding, RequestError, Status,
};
#[cfg(any(windows, target_os = "macos"))]
use super::power::{HostBatteryState, SessionPowerManager, new_session_power_manager};

#[cfg(any(windows, target_os = "macos"))]
fn ignore_status(_: &Status) {}

#[cfg(windows)]
fn host_platform() -> HostPlatform {
    HostPlatform::Windows
}

#[cfg(target_os = "macos")]
fn host_platform() -> HostPlatform {
    HostPlatform::Macos
}

#[cfg(not(any(windows, target_os = "macos")))]
fn host_platform() -> HostPlatform {
    HostPlatform::Linux
}

#[cfg(any(windows, target_os = "macos"))]
fn map_battery(percent: Option<u8>, state: HostBatteryState) -> Option<power_wire::Battery> {
    let percent = percent?;
    if percent > 100 {
        return None;
    }
    let state = if state == HostBatteryState::Charging {
        BatteryState::Charging
    } else if state == HostBatteryState::PluggedIn {
        BatteryState::PluggedIn
    } else if state == HostBatteryState::Battery {
        BatteryState::Battery
    } else {
        return None;
    };
    Some(power_wire::Battery { percent, state })
}

#[cfg(any(windows, target_os = "macos"))]
fn battery_reading() -> Option<power_wire::Battery> {
    let battery = super::power::live_battery()?;
    let percent: Option<u8> = battery.percent.into();
    map_battery(percent, battery.state)
}

#[cfg(not(any(windows, target_os = "macos")))]
fn battery_reading() -> Option<power_wire::Battery> {
    None
}

#[cfg(any(windows, target_os = "macos"))]
fn map_request_error(error: RequestError, availability: Availability) -> Outcome {
    match error {
        RequestError::StaleBinding => Outcome::Stale,
        RequestError::Unsupported => Outcome::Unsupported,
        RequestError::Unavailable => match availability {
            Availability::Denied => Outcome::Denied,
            _ => Outcome::Unavailable,
        },
        RequestError::AcquireFailed | RequestError::Ended => Outcome::Failed,
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

#[allow(dead_code)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum LeaseRelease {
    Active,
    AlreadyReleased,
    Stale,
}

#[allow(dead_code)]
#[derive(Default)]
struct Leases {
    active: Option<String>,
    released: std::collections::VecDeque<String>,
    counter: u64,
}

#[allow(dead_code)]
impl Leases {
    const MAX_RELEASED: usize = 8;

    fn reset(&mut self) {
        self.active = None;
        self.released.clear();
        self.counter = 0;
    }

    fn active(&self) -> Option<&str> {
        self.active.as_deref()
    }

    fn issue(&mut self, session_id: u64) -> String {
        self.counter = self.counter.saturating_add(1);
        let lease = format!("lease-{session_id}-{}", self.counter);
        self.active = Some(lease.clone());
        lease
    }

    fn remember_released(&mut self, lease: String) {
        if self.released.iter().any(|held| held == &lease) {
            return;
        }
        if self.released.len() >= Self::MAX_RELEASED {
            self.released.pop_front();
        }
        self.released.push_back(lease);
    }

    /// Clear the active lease because its hold was released by a mode change.
    fn clear_active(&mut self) {
        if let Some(active) = self.active.take() {
            self.remember_released(active);
        }
    }

    fn release(&mut self, lease_id: &str) -> LeaseRelease {
        if let Some(active) = self.active.as_deref() {
            if active == lease_id {
                let released = self.active.take().expect("active lease checked above");
                self.remember_released(released);
                return LeaseRelease::Active;
            }
        }
        if self.released.iter().any(|held| held == lease_id) {
            return LeaseRelease::AlreadyReleased;
        }
        LeaseRelease::Stale
    }
}

fn invalid_request_result(session_id: u64, frame: &Frame) -> Option<Frame> {
    let (request_id, operation) = match frame {
        Frame::Acquire { request_id } if *request_id > 0 => (*request_id, Operation::Acquire),
        Frame::Release { request_id, .. } if *request_id > 0 => (*request_id, Operation::Release),
        _ => return None,
    };
    Some(Frame::Result {
        session_reference: session_id,
        request_id,
        operation,
        outcome: Outcome::Failed,
        lease_id: None,
    })
}

pub(super) struct SessionPower {
    session_id: u64,
    generation: u64,
    leases: Leases,
    #[cfg(any(windows, target_os = "macos"))]
    manager: SessionPowerManager<fn(&Status)>,
    #[cfg(any(windows, target_os = "macos"))]
    binding: Binding,
}

impl SessionPower {
    pub(super) fn new(session_id: u64) -> Self {
        Self {
            session_id,
            generation: 0,
            leases: Leases::default(),
            #[cfg(any(windows, target_os = "macos"))]
            manager: new_session_power_manager(ignore_status as fn(&Status)),
            #[cfg(any(windows, target_os = "macos"))]
            binding: Binding {
                owner_epoch: 1,
                device_id: session_id,
                connection_epoch: 1,
            },
        }
    }

    pub(super) fn start(&mut self, out: &Outbox, view_only: bool) -> Result<()> {
        self.leases.reset();
        self.generation = 0;
        #[cfg(any(windows, target_os = "macos"))]
        {
            let access = if view_only {
                HostAccess::Excluded
            } else {
                HostAccess::Allowed
            };
            let _ = self.manager.update(self.binding, access);
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        let _ = view_only;
        self.send_status(out)
    }

    pub(super) fn set_view_only(&mut self, out: &Outbox, on: bool) -> Result<()> {
        #[cfg(any(windows, target_os = "macos"))]
        {
            let access = if on {
                HostAccess::Excluded
            } else {
                HostAccess::Allowed
            };
            let _ = self.manager.update(self.binding, access);
            if on {
                let _ = self.manager.release(self.binding);
            }
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        let _ = on;
        self.leases.clear_active();
        self.send_status(out)
    }

    pub(super) fn handle_request(&mut self, out: &Outbox, header: EnvelopeHeader) -> Result<()> {
        let Some(payload) = power_wire::controller_payload(&header) else {
            return Ok(());
        };
        let Ok(frame) = serde_json::from_slice::<Frame>(payload) else {
            return Ok(());
        };
        if !frame.valid() {
            if let Some(result) = invalid_request_result(self.session_id, &frame) {
                return self.send_frame(out, &result);
            }
            return Ok(());
        }
        match frame {
            Frame::Acquire { request_id } => {
                let (outcome, lease_id) = self.acquire_lease();
                self.send_result(out, request_id, Operation::Acquire, outcome, lease_id)
            }
            Frame::Release {
                request_id,
                lease_id,
            } => {
                let outcome = self.release_lease(&lease_id);
                self.send_result(out, request_id, Operation::Release, outcome, None)
            }
            Frame::Status { .. } | Frame::Result { .. } => Ok(()),
        }
    }

    #[cfg(any(windows, target_os = "macos"))]
    fn acquire_lease(&mut self) -> (Outcome, Option<String>) {
        if let Some(active) = self.leases.active() {
            if self.manager.is_held() {
                return (Outcome::Ok, Some(active.to_owned()));
            }
            self.leases.clear_active();
        }
        let availability = self.manager.status().availability;
        match self.manager.request(self.binding) {
            Ok(()) => {
                let lease = self.leases.issue(self.session_id);
                (Outcome::Ok, Some(lease))
            }
            Err(error) => (map_request_error(error, availability), None),
        }
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    fn acquire_lease(&mut self) -> (Outcome, Option<String>) {
        (Outcome::Unsupported, None)
    }

    #[cfg(any(windows, target_os = "macos"))]
    fn release_lease(&mut self, lease_id: &str) -> Outcome {
        match self.leases.release(lease_id) {
            LeaseRelease::Active => {
                let _ = self.manager.release(self.binding);
                Outcome::Ok
            }
            LeaseRelease::AlreadyReleased => Outcome::Ok,
            LeaseRelease::Stale => Outcome::Stale,
        }
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    fn release_lease(&mut self, _lease_id: &str) -> Outcome {
        Outcome::Unsupported
    }

    pub(super) fn refresh(&mut self, out: &Outbox) -> Result<()> {
        #[cfg(any(windows, target_os = "macos"))]
        self.manager.refresh();
        self.send_status(out)
    }

    pub(super) fn end(&mut self) {
        #[cfg(any(windows, target_os = "macos"))]
        self.manager.end();
        self.leases.reset();
    }

    fn send_status(&mut self, out: &Outbox) -> Result<()> {
        self.generation = self.generation.saturating_add(1);
        #[cfg(any(windows, target_os = "macos"))]
        let (access, negotiated_sleep_hold) = {
            let availability = self.manager.status().availability;
            let access = match availability {
                Availability::Allowed => Access::Allowed,
                Availability::Excluded => Access::Excluded,
                Availability::Denied => Access::Denied,
                Availability::Unsupported => Access::Unsupported,
                Availability::Revoked => Access::Revoked,
                Availability::Disconnected => Access::Excluded,
            };
            (access, true)
        };
        #[cfg(not(any(windows, target_os = "macos")))]
        let (access, negotiated_sleep_hold) = (Access::Unsupported, false);
        let observed_at = now_ms();
        let expires_at = observed_at.saturating_add(power_wire::TTL_MS);
        let frame = Frame::Status {
            session_reference: self.session_id,
            generation: self.generation,
            access,
            host_platform: host_platform(),
            negotiated_sleep_hold,
            observed_at,
            expires_at,
            battery: battery_reading(),
        };
        self.send_frame(out, &frame)
    }

    fn send_result(
        &self,
        out: &Outbox,
        request_id: u64,
        operation: Operation,
        outcome: Outcome,
        lease_id: Option<String>,
    ) -> Result<()> {
        let frame = Frame::Result {
            session_reference: self.session_id,
            request_id,
            operation,
            outcome,
            lease_id,
        };
        self.send_frame(out, &frame)
    }

    fn send_frame(&self, out: &Outbox, frame: &Frame) -> Result<()> {
        out.send(&HostMsg::ModuleBulk(frame.host_header()))?;
        Ok(())
    }
}

impl Drop for SessionPower {
    fn drop(&mut self) {
        self.end();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leases_release_once_and_retry_idempotently() {
        let mut leases = Leases::default();
        let first = leases.issue(7);
        assert_eq!(first, "lease-7-1");
        assert_eq!(leases.active(), Some("lease-7-1"));
        assert_eq!(leases.release("lease-7-other"), LeaseRelease::Stale);
        assert_eq!(leases.active(), Some("lease-7-1"));
        assert_eq!(leases.release(&first), LeaseRelease::Active);
        assert!(leases.active().is_none());
        assert_eq!(leases.release(&first), LeaseRelease::AlreadyReleased);

        let second = leases.issue(7);
        assert_eq!(second, "lease-7-2");
        assert_eq!(leases.release(&first), LeaseRelease::AlreadyReleased);
        assert_eq!(leases.active(), Some("lease-7-2"));
        assert_eq!(leases.release(&second), LeaseRelease::Active);
    }

    #[test]
    fn clearing_the_active_lease_accepts_a_late_release() {
        let mut leases = Leases::default();
        let lease = leases.issue(9);
        leases.clear_active();
        assert!(leases.active().is_none());
        assert_eq!(leases.release(&lease), LeaseRelease::AlreadyReleased);
        assert_eq!(leases.release("lease-9-unknown"), LeaseRelease::Stale);
    }

    #[test]
    fn invalid_controller_frames_produce_a_failed_result_when_identifiable() {
        let zero = Frame::Acquire { request_id: 0 };
        assert_eq!(invalid_request_result(3, &zero), None);
        let release = Frame::Release {
            request_id: 4,
            lease_id: String::new(),
        };
        assert_eq!(
            invalid_request_result(3, &release),
            Some(Frame::Result {
                session_reference: 3,
                request_id: 4,
                operation: Operation::Release,
                outcome: Outcome::Failed,
                lease_id: None,
            })
        );
        let status = Frame::Status {
            session_reference: 3,
            generation: 1,
            access: Access::Allowed,
            host_platform: HostPlatform::Macos,
            negotiated_sleep_hold: true,
            observed_at: 10,
            expires_at: 20,
            battery: None,
        };
        assert_eq!(invalid_request_result(3, &status), None);
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn request_errors_map_to_wire_outcomes() {
        assert_eq!(
            map_request_error(RequestError::StaleBinding, Availability::Allowed),
            Outcome::Stale
        );
        assert_eq!(
            map_request_error(RequestError::Unsupported, Availability::Unsupported),
            Outcome::Unsupported
        );
        assert_eq!(
            map_request_error(RequestError::Unavailable, Availability::Excluded),
            Outcome::Unavailable
        );
        assert_eq!(
            map_request_error(RequestError::Unavailable, Availability::Denied),
            Outcome::Denied
        );
        assert_eq!(
            map_request_error(RequestError::AcquireFailed, Availability::Allowed),
            Outcome::Failed
        );
        assert_eq!(
            map_request_error(RequestError::Ended, Availability::Allowed),
            Outcome::Failed
        );
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn battery_mapping_requires_a_valid_reading() {
        assert_eq!(
            map_battery(Some(57), HostBatteryState::Charging),
            Some(power_wire::Battery {
                percent: 57,
                state: BatteryState::Charging,
            })
        );
        assert_eq!(
            map_battery(Some(42), HostBatteryState::Battery),
            Some(power_wire::Battery {
                percent: 42,
                state: BatteryState::Battery,
            })
        );
        assert_eq!(
            map_battery(Some(100), HostBatteryState::PluggedIn),
            Some(power_wire::Battery {
                percent: 100,
                state: BatteryState::PluggedIn,
            })
        );
        assert_eq!(map_battery(None, HostBatteryState::Charging), None);
        assert_eq!(map_battery(Some(101), HostBatteryState::Charging), None);
    }
}
