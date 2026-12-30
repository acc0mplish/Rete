#if RETE_MANAGED_BROADCAST_FIXTURE
import Foundation

@main
enum ManagedBroadcastReportFixture {
    private enum FixtureError: Error { case invalidTransition, invalidReport }

    static func main() throws {
        let old = BroadcastReadiness.Session(generation: UUID())
        let relaunched = BroadcastReadiness.Session(generation: UUID())
        let revision = UUID()
        let now: TimeInterval = 100
        var reports: [String: ManagedBroadcastReport] = [:]

        func binding(_ epoch: Int64) -> ManagedBroadcastReport.Binding {
            .init(organizationId: "synthetic-org", siteId: "synthetic-site", deviceId: "synthetic-ios",
                  generation: 1, observationEpoch: epoch)
        }

        func heartbeat(_ session: BroadcastReadiness.Session, at updated: TimeInterval = 100)
            -> BroadcastReadiness.Heartbeat {
            .init(generation: session.generation, revision: revision, lifecycle: session.lifecycle, updated: updated)
        }

        func record(
            _ name: String, _ sequence: Int64, session: BroadcastReadiness.Session,
            snapshot: BroadcastReadiness.Heartbeat?, current: BroadcastReadiness.Heartbeat?,
            epoch: Int64, shareGeneration: Int64
        ) throws {
            guard let report = ManagedBroadcastReport.share(
                binding: binding(epoch), sequence: sequence, shareGeneration: shareGeneration,
                session: session, snapshot: snapshot, current: current, now: now
            ) else { throw FixtureError.invalidReport }
            reports[name] = report
        }

        guard let controller = ManagedBroadcastReport.controller(binding: binding(1), sequence: 1) else {
            throw FixtureError.invalidReport
        }
        reports["controller"] = controller

        try record("starting", 1, session: old, snapshot: nil, current: nil, epoch: 2, shareGeneration: 1)
        guard old.start(observe: {}, reconcile: {}, publish: {}) else { throw FixtureError.invalidTransition }
        let oldSignal = heartbeat(old)
        try record("running", 2, session: old, snapshot: oldSignal, current: oldSignal,
                   epoch: 2, shareGeneration: 1)
        // App relaunch renews the observation epoch while the extension may still be running.
        try record("missingAfterRelaunch", 1, session: old, snapshot: oldSignal, current: nil,
                   epoch: 3, shareGeneration: 1)
        let wrongRevision = BroadcastReadiness.Heartbeat(
            generation: old.generation, revision: UUID(), lifecycle: .running, updated: now
        )
        try record("wrongRevision", 2, session: old, snapshot: oldSignal, current: wrongRevision,
                   epoch: 3, shareGeneration: 1)

        guard relaunched.start(observe: {}, reconcile: {}, publish: {}) else { throw FixtureError.invalidTransition }
        try record("wrongGeneration", 3, session: relaunched, snapshot: oldSignal, current: oldSignal,
                   epoch: 3, shareGeneration: 2)
        let stale = heartbeat(relaunched, at: now - BroadcastReadiness.heartbeatInterval * 3)
        try record("expiredHeartbeat", 4, session: relaunched, snapshot: stale, current: stale,
                   epoch: 3, shareGeneration: 2)
        let fresh = heartbeat(relaunched)
        try record("recovered", 5, session: relaunched, snapshot: fresh, current: fresh,
                   epoch: 3, shareGeneration: 2)
        guard relaunched.setPaused(true) else { throw FixtureError.invalidTransition }
        let paused = heartbeat(relaunched)
        try record("paused", 6, session: relaunched, snapshot: paused, current: paused,
                   epoch: 3, shareGeneration: 2)
        guard relaunched.setPaused(false) else { throw FixtureError.invalidTransition }
        let resumed = heartbeat(relaunched)
        try record("resumed", 7, session: relaunched, snapshot: resumed, current: resumed,
                   epoch: 3, shareGeneration: 2)
        // Model a running report delivered out of order with a higher sequence than the stop.
        try record("queuedBeforeStop", 9, session: relaunched, snapshot: resumed, current: resumed,
                   epoch: 3, shareGeneration: 2)
        guard relaunched.stop(requestedBy: relaunched.generation) else { throw FixtureError.invalidTransition }
        try record("stopped", 8, session: relaunched, snapshot: resumed, current: resumed,
                   epoch: 3, shareGeneration: 2)
        FileHandle.standardOutput.write(try JSONEncoder().encode(reports))
    }
}
#endif
