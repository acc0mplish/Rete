#if RETE_MANAGED_BROADCAST_OBSERVATION_FIXTURE
import Foundation

@main
enum ManagedBroadcastObservationFixture {
    private enum FixtureError: Error { case invalidTransition, unexpectedPublication }

    static func main() throws {
        let first = BroadcastReadiness.Session(generation: UUID())
        let replacement = BroadcastReadiness.Session(generation: UUID())
        let now: TimeInterval = 100
        var emitted: [ManagedBroadcastReport] = []
        var reports: [String: ManagedBroadcastReport] = [:]

        func observer(_ generation: Int64) -> ManagedBroadcastObservation {
            ManagedBroadcastObservation(
                binding: .init(organizationId: "synthetic-org", siteId: "synthetic-site",
                               deviceId: "synthetic-ios", generation: 1, observationEpoch: generation),
                shareGeneration: generation, firstSequence: 1
            ) { emitted.append($0) }
        }

        func heartbeat(_ session: BroadcastReadiness.Session) -> BroadcastReadiness.Heartbeat {
            .init(generation: session.generation, revision: UUID(), lifecycle: session.lifecycle, updated: now)
        }

        func capture(_ name: String, after publish: () -> Void) throws {
            let count = emitted.count
            publish()
            guard emitted.count == count + 1, let report = emitted.last else {
                throw FixtureError.unexpectedPublication
            }
            reports[name] = report
        }

        func publish(_ observer: ManagedBroadcastObservation, _ session: BroadcastReadiness.Session,
                     age: TimeInterval = 0) {
            let sample = heartbeat(session)
            observer.publish(session: session, snapshot: sample, current: sample, now: now + age)
        }

        let initial = observer(1)
        try capture("starting") { publish(initial, first) }
        try capture("running") {
            _ = first.start(observe: {}, reconcile: {}, publish: { publish(initial, first) })
        }
        guard first.setPaused(true) else { throw FixtureError.invalidTransition }
        try capture("paused") { publish(initial, first) }
        guard first.setPaused(false) else { throw FixtureError.invalidTransition }
        try capture("resumed") { publish(initial, first) }
        let count = emitted.count
        initial.publish(session: first, snapshot: heartbeat(first), current: heartbeat(first), now: now)
        initial.publish(session: first, snapshot: heartbeat(first), current: nil, now: now)
        guard emitted.count == count else { throw FixtureError.unexpectedPublication }
        try capture("expired") { publish(initial, first, age: BroadcastReadiness.heartbeatInterval * 3) }

        let next = observer(2)
        try capture("restarted") { publish(next, replacement) }
        guard !first.stop(requestedBy: replacement.generation), first.stop(requestedBy: first.generation) else {
            throw FixtureError.invalidTransition
        }
        let beforeLateStop = emitted.count
        initial.publish(session: first, snapshot: heartbeat(first), current: heartbeat(replacement), now: now)
        publish(initial, replacement)
        guard emitted.count == beforeLateStop else { throw FixtureError.unexpectedPublication }
        try capture("replacementRunning") {
            _ = replacement.start(observe: {}, reconcile: {}, publish: { publish(next, replacement) })
        }
        guard replacement.stop(requestedBy: replacement.generation) else { throw FixtureError.invalidTransition }
        try capture("stopped") { publish(next, replacement) }
        let afterStop = emitted.count
        publish(next, replacement)
        guard !replacement.setPaused(false), emitted.count == afterStop else {
            throw FixtureError.unexpectedPublication
        }
        FileHandle.standardOutput.write(try JSONEncoder().encode(reports))
    }
}
#endif
