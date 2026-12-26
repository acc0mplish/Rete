//! Per-session audit event rate limit and aggregation.
//!
//! PRD-3 format freeze: "event rate limit is 60 events per session per minute;
//! excess events are merged into one aggregate record." The PRD does not fix
//! the window alignment or aggregate record layout beyond that rule. This
//! implementation makes the choice explicit:
//!
//! * Windows are fixed Unix-minute windows (`now / 60`). The first 60 events
//!   observed for a session inside one window are written individually.
//! * Every later event in that window is suppressed and folded into one
//!   pending aggregate carrying the template of the first suppressed event and
//!   the count of suppressed events.
//! * When the session advances to a new window (or the caller flushes the
//!   session), the pending aggregate is emitted as one record. Its timestamp is
//!   the timestamp of the last suppressed event.
//! * The aggregate summary is the frozen `[u64, u64]` payload
//!   `[suppressed_count, window_secs]`. Local events (`3..=6`) must keep the
//!   frozen empty summary and zero identifiers, so their aggregate record uses
//!   an empty summary and the verified event-flow count is not stored in the
//!   record. The suppressed count remains available in memory on
//!   [`PendingAggregate::suppressed_count`] and in [`RateDecision`] before the
//!   aggregate is written; this is a constraint of the frozen local-event
//!   verification rule, not a missing aggregate record.

use std::collections::BTreeMap;

use crate::record::{AuditRecord, LOCAL_EVENTS, aggregate_summary};

/// Frozen per-session event limit per minute.
pub const EVENT_RATE_LIMIT: usize = 60;
/// Frozen rate-limit window in seconds.
pub const EVENT_RATE_WINDOW_SECS: u64 = 60;

/// Rate-limit configuration.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RateLimitConfig {
    /// Maximum individually written events per session and window.
    pub limit: usize,
    /// Fixed window length in Unix seconds.
    pub window_secs: u64,
}

impl Default for RateLimitConfig {
    fn default() -> Self {
        Self {
            limit: EVENT_RATE_LIMIT,
            window_secs: EVENT_RATE_WINDOW_SECS,
        }
    }
}

/// Fields copied from the first suppressed event into the aggregate record.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EventTemplate {
    /// Audit event value (`0..=9` for caller events).
    pub event: u8,
    /// Module identifier.
    pub module: String,
    /// Reason byte.
    pub reason: u8,
    /// Peer device identifier (zero for local events).
    pub peer_device: [u8; 16],
    /// Session identifier.
    pub session_id: [u8; 16],
}

/// Pending aggregate for one session and window.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingAggregate {
    /// Fields of the first suppressed event.
    pub template: EventTemplate,
    /// Number of suppressed events folded into this aggregate.
    pub suppressed_count: u32,
    /// Timestamp of the most recent suppressed event.
    pub last_timestamp: u64,
    /// Fixed window index (`now / window_secs`).
    pub window_index: u64,
    /// Configured window length in seconds.
    pub window_secs: u64,
}

impl PendingAggregate {
    /// Builds the chained aggregate record using `prev_hash`.
    ///
    /// The record always carries [`PendingAggregate::suppressed_count`] only
    /// inside the `[suppressed_count, window_secs]` summary for non-local
    /// events. Local events (`3..=6`) are bound by the frozen E-06 verifier
    /// rule to an empty summary and zero identifiers; for those events the
    /// aggregate record is still written once, but the suppressed count is not
    /// encoded in the record. Read [`PendingAggregate::suppressed_count`]
    /// before calling this method when the caller needs to retain that count
    /// elsewhere.
    pub fn into_record(self, prev_hash: [u8; 32]) -> AuditRecord {
        let summary = if LOCAL_EVENTS.contains(&self.template.event) {
            Vec::new()
        } else {
            aggregate_summary(u64::from(self.suppressed_count), self.window_secs)
        };
        AuditRecord::chained(
            prev_hash,
            self.last_timestamp,
            self.template.event,
            self.template.module,
            self.template.reason,
            self.template.peer_device,
            self.template.session_id,
            summary,
        )
    }
}

/// Result of observing one event against the session limit.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RateDecision {
    /// Whether the caller should write this event as an individual record.
    pub write_individual: bool,
    /// Aggregate due for a previous window of the same session, if any.
    pub due_aggregate: Option<PendingAggregate>,
    /// Number of events currently suppressed in this window.
    pub suppressed_in_window: u32,
}

#[derive(Clone, Debug)]
struct SessionState {
    window_index: u64,
    accepted: u32,
    pending: Option<PendingAggregate>,
}

/// Rate-limit decision computed without mutating limiter state.
///
/// Storage code persists a record under `audit.lock` before committing the
/// plan so that lock, recovery and I/O failures never consume quota or drop a
/// pending aggregate.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RatePlan {
    pub(crate) window_index: u64,
    pub(crate) window_secs: u64,
    pub(crate) write_individual: bool,
    pub(crate) suppressed: bool,
    pub(crate) due_aggregate: Option<PendingAggregate>,
    pub(crate) suppressed_in_window_after: u32,
}

/// Pure per-session event rate limiter and aggregator.
#[derive(Clone, Debug)]
pub struct SessionRateLimiter {
    config: RateLimitConfig,
    sessions: BTreeMap<[u8; 16], SessionState>,
}

impl SessionRateLimiter {
    /// Creates a limiter with the frozen 60-per-minute defaults.
    pub fn new() -> Self {
        Self::with_config(RateLimitConfig::default())
    }

    /// Creates a limiter with an explicit configuration (tests).
    pub fn with_config(config: RateLimitConfig) -> Self {
        Self {
            config,
            sessions: BTreeMap::new(),
        }
    }

    /// Returns the active configuration.
    pub fn config(&self) -> RateLimitConfig {
        self.config
    }

    /// Observes one event for `session_id` at `now`.
    pub fn observe(
        &mut self,
        session_id: [u8; 16],
        now: u64,
        mut template: EventTemplate,
    ) -> RateDecision {
        template.session_id = session_id;
        let plan = self.plan(session_id, now);
        self.commit(session_id, now, &template, &plan);
        RateDecision {
            write_individual: plan.write_individual,
            due_aggregate: plan.due_aggregate,
            suppressed_in_window: plan.suppressed_in_window_after,
        }
    }

    /// Computes the admission decision without mutating limiter state.
    pub(crate) fn plan(&self, session_id: [u8; 16], now: u64) -> RatePlan {
        let window_secs = self.config.window_secs.max(1);
        let window_index = now / window_secs;
        let state = self.sessions.get(&session_id);
        let (due_aggregate, base_accepted, base_pending) = match state {
            Some(state) if state.window_index == window_index => {
                (None, state.accepted, state.pending.clone())
            }
            Some(state) => (state.pending.clone(), 0, None),
            None => (None, 0, None),
        };
        if (base_accepted as usize) < self.config.limit {
            RatePlan {
                window_index,
                window_secs,
                write_individual: true,
                suppressed: false,
                due_aggregate,
                suppressed_in_window_after: base_pending
                    .as_ref()
                    .map_or(0, |pending| pending.suppressed_count),
            }
        } else {
            RatePlan {
                window_index,
                window_secs,
                write_individual: false,
                suppressed: true,
                due_aggregate,
                suppressed_in_window_after: base_pending
                    .as_ref()
                    .map_or(1, |pending| pending.suppressed_count.saturating_add(1)),
            }
        }
    }

    /// Commits a previously computed plan to limiter state.
    pub(crate) fn commit(
        &mut self,
        session_id: [u8; 16],
        now: u64,
        template: &EventTemplate,
        plan: &RatePlan,
    ) {
        let state = self.sessions.entry(session_id).or_insert(SessionState {
            window_index: plan.window_index,
            accepted: 0,
            pending: None,
        });
        if plan.due_aggregate.is_some() || state.window_index != plan.window_index {
            state.window_index = plan.window_index;
            state.accepted = 0;
            state.pending = None;
        }
        if plan.write_individual {
            state.accepted = state.accepted.saturating_add(1);
        } else {
            match &mut state.pending {
                Some(pending) => {
                    pending.suppressed_count = pending.suppressed_count.saturating_add(1);
                    pending.last_timestamp = now;
                }
                None => {
                    let mut template = template.clone();
                    template.session_id = session_id;
                    state.pending = Some(PendingAggregate {
                        template,
                        suppressed_count: 1,
                        last_timestamp: now,
                        window_index: plan.window_index,
                        window_secs: plan.window_secs,
                    });
                }
            }
        }
    }

    /// Commits only the consumption of a due previous-window aggregate.
    ///
    /// Used when the aggregate record is durable but the current event was not
    /// admitted, so the old pending aggregate is not restored and the current
    /// event's quota is left untouched.
    pub(crate) fn commit_due_only(&mut self, session_id: [u8; 16], plan: &RatePlan) {
        if plan.due_aggregate.is_none() {
            return;
        }
        let state = self.sessions.entry(session_id).or_insert(SessionState {
            window_index: plan.window_index,
            accepted: 0,
            pending: None,
        });
        state.window_index = plan.window_index;
        state.accepted = 0;
        state.pending = None;
    }

    /// Restores a pending aggregate after a flush write failed before the
    /// record became durable.
    pub(crate) fn restore_pending(&mut self, pending: PendingAggregate) {
        let session_id = pending.template.session_id;
        let accepted = self.config.limit.min(u32::MAX as usize) as u32;
        match self.sessions.get_mut(&session_id) {
            Some(state) if state.window_index == pending.window_index => {
                state.pending = Some(pending);
            }
            Some(state) => {
                state.window_index = pending.window_index;
                state.accepted = accepted;
                state.pending = Some(pending);
            }
            None => {
                self.sessions.insert(
                    session_id,
                    SessionState {
                        window_index: pending.window_index,
                        accepted,
                        pending: Some(pending),
                    },
                );
            }
        }
    }

    /// Removes and returns one session's pending aggregate, if any.
    pub fn flush_session(&mut self, session_id: &[u8; 16]) -> Option<PendingAggregate> {
        self.sessions
            .get_mut(session_id)
            .and_then(|state| state.pending.take())
    }

    /// Removes and returns a session's state, including any pending aggregate.
    pub fn remove_session(&mut self, session_id: &[u8; 16]) -> Option<PendingAggregate> {
        self.sessions
            .remove(session_id)
            .and_then(|state| state.pending)
    }

    /// Drains every pending aggregate in deterministic session-id order.
    pub fn flush_all(&mut self) -> Vec<PendingAggregate> {
        let mut drained = Vec::new();
        for state in self.sessions.values_mut() {
            if let Some(pending) = state.pending.take() {
                drained.push(pending);
            }
        }
        drained
    }

    /// Returns the number of events suppressed in the current window.
    pub fn suppressed_in_window(&self, session_id: &[u8; 16]) -> u32 {
        self.sessions
            .get(session_id)
            .and_then(|state| state.pending.as_ref())
            .map_or(0, |pending| pending.suppressed_count)
    }
}

impl Default for SessionRateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::{frame_record, verify_bytes};

    fn template(event: u8) -> EventTemplate {
        EventTemplate {
            event,
            module: "terminal".to_owned(),
            reason: 4,
            peer_device: [1u8; 16],
            session_id: [2u8; 16],
        }
    }

    #[test]
    fn first_sixty_events_are_individual_and_excess_is_one_aggregate() {
        let mut limiter = SessionRateLimiter::new();
        let session = [2u8; 16];
        let now = 600;
        let mut records = Vec::new();
        let mut prev = [0u8; 32];
        for _ in 0..EVENT_RATE_LIMIT {
            let decision = limiter.observe(session, now, template(0));
            assert!(decision.write_individual);
            assert!(decision.due_aggregate.is_none());
            let record =
                AuditRecord::chained(prev, now, 0, "terminal", 4, [1u8; 16], session, Vec::new());
            prev = record.hash;
            records.push(record);
        }
        for index in 0..7 {
            let decision = limiter.observe(session, now, template(2));
            assert!(!decision.write_individual, "excess event {index}");
            assert!(decision.due_aggregate.is_none());
        }
        let aggregate = limiter.flush_session(&session).unwrap();
        assert_eq!(aggregate.suppressed_count, 7);
        let record = aggregate.into_record(prev);
        records.push(record);
        let mut bytes = Vec::new();
        for record in &records {
            bytes.extend_from_slice(&frame_record(record).unwrap());
        }
        assert!(verify_bytes(&bytes).valid);
        let aggregate_record = AuditRecord::from_cbor(
            crate::engine::scan(&bytes)
                .frames
                .last()
                .unwrap()
                .frame
                .body,
        )
        .unwrap();
        assert_eq!(
            crate::record::parse_aggregate_summary(&aggregate_record.summary),
            Some((7, 60))
        );
    }

    #[test]
    fn sessions_are_independent_and_window_roll_flushes_previous() {
        let mut limiter = SessionRateLimiter::new();
        let first = [1u8; 16];
        let second = [2u8; 16];
        for _ in 0..EVENT_RATE_LIMIT {
            assert!(limiter.observe(first, 120, template(0)).write_individual);
        }
        for _ in 0..(EVENT_RATE_LIMIT - 1) {
            assert!(limiter.observe(second, 120, template(0)).write_individual);
        }
        assert!(!limiter.observe(first, 150, template(0)).write_individual);
        assert!(limiter.observe(second, 150, template(0)).write_individual);
        assert_eq!(limiter.suppressed_in_window(&first), 1);
        assert_eq!(limiter.suppressed_in_window(&second), 0);

        let decision = limiter.observe(first, 180, template(0));
        assert!(decision.write_individual);
        let due = decision.due_aggregate.expect("previous window aggregate");
        assert_eq!(due.suppressed_count, 1);
        assert_eq!(due.window_index, 2);
    }

    #[test]
    fn local_event_aggregate_keeps_zero_identifiers_and_empty_summary() {
        let mut limiter = SessionRateLimiter::new();
        let session = [0u8; 16];
        let local = EventTemplate {
            event: 3,
            module: String::new(),
            reason: 4,
            peer_device: [0u8; 16],
            session_id: [0u8; 16],
        };
        for _ in 0..=EVENT_RATE_LIMIT {
            limiter.observe(session, 240, local.clone());
        }
        let aggregate = limiter.flush_session(&session).unwrap();
        let record = aggregate.into_record([0u8; 32]);
        assert_eq!(record.summary, Vec::<u8>::new());
        assert_eq!(record.peer_device, [0u8; 16]);
        assert_eq!(record.session_id, [0u8; 16]);
        assert!(verify_bytes(&frame_record(&record).unwrap()).valid);
    }

    #[test]
    fn flush_all_is_sorted_by_session_id() {
        let mut limiter = SessionRateLimiter::new();
        for session in [[2u8; 16], [1u8; 16]] {
            for _ in 0..=EVENT_RATE_LIMIT {
                limiter.observe(session, 300, template(0));
            }
        }
        let drained = limiter.flush_all();
        assert_eq!(drained.len(), 2);
        assert_eq!(drained[0].template.session_id, [1u8; 16]);
        assert_eq!(drained[1].template.session_id, [2u8; 16]);
        assert_eq!(drained[0].suppressed_count, 1);
        assert_eq!(drained[1].suppressed_count, 1);
        assert!(limiter.flush_all().is_empty());
    }
}
