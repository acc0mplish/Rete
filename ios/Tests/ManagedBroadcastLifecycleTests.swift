import Foundation
import XCTest
@testable import Rete

final class ManagedBroadcastLifecycleTests: XCTestCase {
    private typealias Readiness = BroadcastReadiness
    private typealias Heartbeat = Readiness.Heartbeat
    private typealias Session = Readiness.Session

    private let now: TimeInterval = 100
    private let binding = ManagedBroadcastReport.Binding(
        organizationId: "synthetic-org", siteId: "synthetic-site", deviceId: "synthetic-ios",
        generation: 1, observationEpoch: 2
    )

    func testStopInvalidatesCachedRunningAndClosesPublisher() throws {
        let session = Session(generation: UUID())
        var reports: [ManagedBroadcastReport] = []
        let observer = makeObserver { reports.append($0) }
        start(session)
        let running = heartbeat(session)
        observer.publish(session: session, snapshot: running, current: running, now: now)
        XCTAssertEqual(project(running, current: running), .running(.connected))

        XCTAssertTrue(session.stop(requestedBy: session.generation))
        let stopped = heartbeat(session)
        XCTAssertEqual(project(running, current: stopped), .unavailable)
        XCTAssertEqual(project(stopped, current: stopped), .unavailable)
        observer.publish(session: session, snapshot: running, current: running, now: now)
        XCTAssertEqual(reports.count, 1)
        XCTAssertEqual(try directPhase(session, snapshot: nil, current: nil), "stopped")

        observer.publish(session: session, snapshot: stopped, current: stopped, now: now)
        observer.publish(session: session, snapshot: stopped, current: stopped, now: now)
        XCTAssertEqual(try reports.map { try field("phase", from: $0, as: String.self) },
                       ["running", "stopped"])
        XCTAssertFalse(session.active)
    }

    func testClockRollbackBarsCachedPairEvenAfterRefresh() throws {
        let session = Session(generation: UUID())
        start(session)
        let old = heartbeat(session, at: now + 1)
        var current = try reload(old)
        var clock = now
        let reader = Readiness.AppReader(now: { clock }, current: { current })
        let cached = HostLive(heartbeat: try reload(old), server: "connected")
        XCTAssertNil(reader.load(cached))
        clock += 2
        XCTAssertNil(reader.load(cached))
        XCTAssertEqual(reader.readiness(cached.heartbeat, server: cached.server), .unavailable)
        current = heartbeat(session, at: clock)
        let fresh = HostLive(heartbeat: current, server: "connected")
        XCTAssertEqual(reader.load(fresh), fresh)
        clock += 1
        XCTAssertEqual(reader.readiness(fresh.heartbeat, server: fresh.server), .running(.connected))
        XCTAssertEqual(reader.load(fresh), fresh)
        current = heartbeat(session, at: clock)
        XCTAssertNil(reader.load(fresh))
        current = old
        XCTAssertNil(reader.load(cached))
        XCTAssertTrue(session.stop(requestedBy: session.generation))
        current = heartbeat(session, at: clock)
        XCTAssertNil(reader.load(fresh))
        XCTAssertNil(reader.load(HostLive(heartbeat: current, server: "connected")))
    }

    func testRelaunchRejectsOldSnapshotsAndDelayedPriorGeneration() throws {
        let old = Session(generation: UUID())
        start(old)
        let oldRunning = heartbeat(old)
        XCTAssertTrue(old.stop(requestedBy: old.generation))
        let oldStopped = heartbeat(old)

        // Decode persisted snapshots into fresh values, as an app relaunch would.
        let relaunchedRunning = try reload(oldRunning)
        let relaunchedStopped = try reload(oldStopped)
        XCTAssertEqual(project(relaunchedRunning, current: nil), .unavailable)
        XCTAssertEqual(project(relaunchedStopped, current: oldStopped), .unavailable)
        XCTAssertEqual(try directPhase(nil, snapshot: relaunchedRunning, current: oldRunning), "unknown")

        let replacement = Session(generation: UUID())
        var reports: [ManagedBroadcastReport] = []
        let observer = makeObserver { reports.append($0) }
        let starting = heartbeat(replacement)
        observer.publish(session: replacement, snapshot: starting, current: starting, now: now)
        XCTAssertEqual(project(relaunchedRunning, current: starting), .unavailable)
        XCTAssertEqual(project(starting, current: starting), .unavailable)

        start(replacement)
        let running = heartbeat(replacement)
        XCTAssertFalse(replacement.stop(requestedBy: old.generation))
        for stale in [relaunchedRunning, relaunchedStopped] {
            XCTAssertEqual(project(stale, current: running), .unavailable)
            observer.publish(session: replacement, snapshot: stale, current: running, now: now)
        }
        observer.publish(session: replacement, snapshot: relaunchedRunning, current: oldRunning, now: now)
        observer.publish(session: old, snapshot: relaunchedStopped, current: oldStopped, now: now)
        XCTAssertEqual(reports.count, 1)
        XCTAssertEqual(try directPhase(replacement, snapshot: relaunchedRunning, current: oldRunning), "unknown")
        XCTAssertEqual(project(running, current: running), .running(.connected))
        observer.publish(session: replacement, snapshot: running, current: running, now: now)
        XCTAssertEqual(try reports.map { try field("phase", from: $0, as: String.self) },
                       ["starting", "running"])
        XCTAssertEqual(try reports.map { try field("sequence", from: $0, as: Int64.self) }, [1, 2])
    }

    func testOwnedRunningAndPausedAcrossSnapshotInvalidationWindow() throws {
        let session = Session(generation: UUID())
        var reports: [ManagedBroadcastReport] = []
        let observer = makeObserver { reports.append($0) }
        start(session)
        let running = heartbeat(session)
        observer.publish(session: session, snapshot: running, current: running, now: now)
        XCTAssertEqual(project(running, current: running), .running(.connected))

        let refreshed = heartbeat(session)
        observer.publish(session: session, snapshot: running, current: refreshed, now: now)
        XCTAssertEqual(reports.count, 1)
        XCTAssertEqual(project(running, current: refreshed), .unavailable)
        XCTAssertEqual(try directPhase(session, snapshot: running, current: refreshed), "unknown")
        XCTAssertEqual(project(refreshed, current: refreshed), .running(.connected))

        XCTAssertTrue(session.setPaused(true))
        let paused = heartbeat(session)
        // The current heartbeat advances before the matching payload arrives.
        observer.publish(session: session, snapshot: refreshed, current: paused, now: now)
        XCTAssertEqual(reports.count, 1)
        XCTAssertEqual(project(refreshed, current: paused), .unavailable)
        XCTAssertEqual(try directPhase(session, snapshot: refreshed, current: paused), "unknown")

        observer.publish(session: session, snapshot: paused, current: paused, now: now)
        XCTAssertEqual(project(paused, current: paused), .paused)
        XCTAssertEqual(try reports.map { try field("phase", from: $0, as: String.self) },
                       ["running", "paused"])
    }

    func testMissingFutureAndExpiredObservationsDoNotAppearLive() throws {
        let session = Session(generation: UUID())
        var reports: [ManagedBroadcastReport] = []
        let observer = makeObserver { reports.append($0) }
        start(session)
        let running = heartbeat(session)
        let future = heartbeat(session, at: now + 1)
        let expired = heartbeat(session, at: now - Readiness.heartbeatInterval * 3)
        let samples: [(Heartbeat?, Heartbeat?, String?)] = [
            (nil, running, nil), (running, nil, nil),
            (future, future, "unknown"), (expired, expired, "unknown")
        ]
        for (snapshot, current, emittedPhase) in samples {
            XCTAssertEqual(project(snapshot, current: current), .unavailable)
            XCTAssertEqual(try directPhase(session, snapshot: snapshot, current: current), "unknown")
            let count = reports.count
            observer.publish(session: session, snapshot: snapshot, current: current, now: now)
            if let emittedPhase {
                XCTAssertEqual(reports.count, count + 1)
                XCTAssertEqual(try field("phase", from: XCTUnwrap(reports.last), as: String.self), emittedPhase)
            } else {
                XCTAssertEqual(reports.count, count)
            }
        }
    }

    private func makeObserver(receive: @escaping (ManagedBroadcastReport) -> Void) -> ManagedBroadcastObservation {
        .init(binding: binding, shareGeneration: 2, firstSequence: 1, receive: receive)
    }

    private func start(_ session: Session, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(session.start(observe: {}, reconcile: {}, publish: {}), file: file, line: line)
    }

    private func heartbeat(_ session: Session, at updated: TimeInterval? = nil) -> Heartbeat {
        .init(generation: session.generation, revision: UUID(), lifecycle: session.lifecycle, updated: updated ?? now)
    }

    private func project(_ snapshot: Heartbeat?, current: Heartbeat?) -> Readiness {
        .evaluate(snapshot, current: current, server: "connected", now: now)
    }

    private func reload(_ snapshot: Heartbeat) throws -> Heartbeat {
        try JSONDecoder().decode(Heartbeat.self, from: JSONEncoder().encode(snapshot))
    }

    private func directPhase(_ session: Session?, snapshot: Heartbeat?, current: Heartbeat?) throws -> String {
        let report = try XCTUnwrap(ManagedBroadcastReport.share(
            binding: binding, sequence: 1, shareGeneration: 2,
            session: session, snapshot: snapshot, current: current, now: now
        ))
        return try field("phase", from: report, as: String.self)
    }

    private func field<T>(_ key: String, from report: ManagedBroadcastReport, as type: T.Type) throws -> T {
        let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(report))
        return try XCTUnwrap((json as? [String: Any])?[key] as? T, "Missing or invalid \(key)")
    }
}
