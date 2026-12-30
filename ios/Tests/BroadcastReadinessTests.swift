import Foundation
import XCTest
@testable import Rete

final class BroadcastReadinessTests: XCTestCase {
    private typealias Readiness = BroadcastReadiness
    private let generation = UUID()

    func testStopAlreadyPendingAtObserverRegistrationPreventsReady() {
        let session = Readiness.Session(generation: generation)
        var observing = false
        let started = session.start(observe: { observing = true }, reconcile: {
            XCTAssertTrue(observing)
            XCTAssertTrue(session.stop(requestedBy: generation))
        }, publish: { XCTFail("Pending stop must prevent running publication") })
        XCTAssertFalse(started)
        XCTAssertEqual(session.lifecycle, .stopped)
    }

    func testImmediateStopOnFirstRunningPublicationIsTerminal() {
        let session = Readiness.Session(generation: generation)
        var notify: (() -> Void)?
        let started = session.start(observe: {
            notify = { [generation] in XCTAssertTrue(session.stop(requestedBy: generation)) }
        }, reconcile: {}, publish: {
            XCTAssertEqual(session.lifecycle, .running)
            XCTAssertNotNil(notify)
            notify?()
        })
        XCTAssertFalse(started)
        XCTAssertFalse(session.stop(requestedBy: generation))
        XCTAssertFalse(session.setPaused(true))
        XCTAssertFalse(session.setPaused(false))
        XCTAssertFalse(session.start(observe: {}, reconcile: {}, publish: { XCTFail() }))
        XCTAssertFalse(session.active)
        XCTAssertEqual(session.lifecycle, .stopped)
    }

    func testQueuedStopReconciledBeforeNotificationRunsOnlyOnce() {
        let session = Readiness.Session(generation: generation)
        var pending: UUID?
        var finishes = 0
        func reconcile() { if session.stop(requestedBy: pending) { finishes += 1 } }
        var queued: (() -> Void)?
        let started = session.start(observe: { queued = reconcile }, reconcile: reconcile, publish: {
            XCTAssertNotNil(queued)
            pending = generation
        })
        XCTAssertFalse(started)
        XCTAssertEqual(finishes, 1)
        queued?()
        XCTAssertEqual(finishes, 1)
        XCTAssertFalse(session.active)
    }

    func testPreviousGenerationStopCannotInterruptNewViewOnlyBroadcast() {
        let next = UUID()
        let session = Readiness.Session(generation: next)
        let started = session.start(observe: {}, reconcile: {
            XCTAssertFalse(session.stop(requestedBy: generation))
        }, publish: { XCTAssertEqual(session.lifecycle, .running) })
        XCTAssertTrue(started)
        XCTAssertTrue(Readiness.role.blocksInput)
        XCTAssertTrue(session.setPaused(true))
        XCTAssertFalse(session.stop(requestedBy: generation))
        XCTAssertEqual(session.lifecycle, .paused)
        XCTAssertTrue(session.setPaused(false))
        XCTAssertTrue(session.active)
        XCTAssertTrue(session.stop(requestedBy: next))
        XCTAssertFalse(session.active)
    }

    func testEmptyStartupNeedsFreshMatch() {
        var live: Readiness.Heartbeat?
        var clock: TimeInterval = 100
        let reader = Readiness.AppReader(now: { clock }, current: { live })
        func poll(_ h: Readiness.Heartbeat?) -> Readiness { reader.readiness(h, server: "connected") }
        XCTAssertEqual(poll(nil), .unavailable)
        clock = 102
        live = heartbeat(.running)
        XCTAssertEqual(poll(live), .unavailable)
        let h = heartbeat(.running, updated: 101)
        live = .init(generation: UUID(), revision: h.revision, lifecycle: .running, updated: 101)
        XCTAssertEqual(poll(h), .unavailable)
        XCTAssertEqual(poll(live), .running(.connected))
        live = heartbeat(.running, updated: 101)
        XCTAssertEqual(poll(h), .unavailable)
        live = heartbeat(.paused, updated: 102)
        XCTAssertEqual(poll(live), .paused)
    }

    func testRestoredFirstReadDoesNotProvePublication() {
        let cached = heartbeat(.running, updated: 101)
        var clock: TimeInterval = 100
        var current: Readiness.Heartbeat?
        let reader = Readiness.AppReader(now: { clock }, current: { current })
        func load() -> HostLive? { reader.load(HostLive(heartbeat: current, server: "connected")) }
        clock = 102
        current = cached
        XCTAssertNil(load())
        clock = 103
        XCTAssertNil(load())
        current = .init(generation: generation, revision: cached.revision, lifecycle: .running, updated: clock)
        XCTAssertNil(load())
        current = heartbeat(.running, updated: clock)
        XCTAssertEqual(load()?.heartbeat, current)
    }

    func testMissingCurrentOrNonfiniteClockInvalidatesAcceptedHeartbeat() {
        for missingCurrent in [true, false] {
            var clock: TimeInterval = 100
            var current: Readiness.Heartbeat? = heartbeat(.running)
            let reader = Readiness.AppReader(now: { clock }, current: { current })
            clock = 103
            let accepted = heartbeat(.running, updated: clock)
            current = accepted
            let snapshot = HostLive(heartbeat: accepted, server: "connected")
            XCTAssertEqual(reader.load(snapshot)?.heartbeat, accepted)
            XCTAssertEqual(reader.readiness(accepted, server: "connected"), .running(.connected))

            if missingCurrent { current = nil } else { clock = .nan }
            XCTAssertNil(reader.load(snapshot))
            clock = 104
            current = accepted
            XCTAssertEqual(reader.readiness(accepted, server: "connected"), .unavailable)
            XCTAssertNil(reader.load(snapshot))

            current = heartbeat(.running, updated: accepted.updated)
            XCTAssertEqual(reader.readiness(current, server: "connected"), .unavailable)
            current = heartbeat(.running, updated: clock)
            XCTAssertNil(reader.load(snapshot))
            XCTAssertEqual(reader.readiness(current, server: "connected"), .running(.connected))
        }
    }

    func testRollbackRequiresProgressAndKeepsFollowingPublications() {
        var clock: TimeInterval = 1000
        var current = heartbeat(.running, updated: clock)
        let reader = Readiness.AppReader(now: { clock }, current: { current })
        func poll(_ h: Readiness.Heartbeat) -> Readiness { reader.readiness(h, server: "connected") }
        clock = 100
        XCTAssertNil(reader.load(nil))
        clock = 102
        current = heartbeat(.running, updated: clock)
        let baseline = current
        XCTAssertEqual(poll(current), .unavailable)
        clock = 104
        XCTAssertEqual(poll(current), .unavailable)
        current = heartbeat(.running, updated: clock)
        let running = current
        XCTAssertEqual(poll(baseline), .unavailable)
        XCTAssertEqual(poll(current), .running(.connected))
        XCTAssertEqual(poll(current), .running(.connected))
        clock = 106
        current = heartbeat(.paused, updated: clock)
        XCTAssertEqual(poll(current), .paused)
        current = running
        XCTAssertEqual(poll(current), .unavailable)
        clock = 108
        current = heartbeat(.running, updated: clock)
        XCTAssertEqual(poll(current), .running(.connected))
        clock = 114
        XCTAssertEqual(poll(current), .unavailable)
    }

    func testFreshHeartbeatUsesKnownRelayState() {
        let active = heartbeat(.running)
        XCTAssertEqual(evaluate(active, current: active), .running(.connected))
        XCTAssertEqual(evaluate(active, current: active, server: "connecting"), .running(.connecting))
        XCTAssertEqual(evaluate(active, current: active, server: "disconnected"), .running(.disconnected))
        XCTAssertEqual(evaluate(active, current: active, server: "unknown"), .unavailable)
    }

    func testHeartbeatRejectsFutureExpiredAndMissingEvidence() {
        let active = heartbeat(.running)
        XCTAssertEqual(evaluate(active, current: active, now: 99), .unavailable)
        XCTAssertEqual(evaluate(active, current: active, now: 100), .running(.connected))
        XCTAssertEqual(evaluate(active, current: active, now: 105.99), .running(.connected))
        XCTAssertEqual(evaluate(active, current: active, now: 106), .unavailable)
        XCTAssertEqual(evaluate(active, current: active, now: .infinity), .unavailable)
        let invalid = heartbeat(.running, updated: .infinity)
        XCTAssertEqual(evaluate(invalid, current: invalid), .unavailable)
        XCTAssertEqual(evaluate(nil, current: active), .unavailable)
        XCTAssertEqual(evaluate(active, current: nil), .unavailable)
    }

    func testLifecycleAndPriorRevisionsCannotBeReplayed() {
        let starting = heartbeat(.starting)
        let active = heartbeat(.running)
        let paused = heartbeat(.paused)
        let resumed = heartbeat(.running, updated: 101)
        let stopped = heartbeat(.stopped, updated: 101)
        let restarted = heartbeat(.running, generation: UUID(), updated: 101)
        XCTAssertEqual(evaluate(starting, current: starting), .unavailable)
        XCTAssertEqual(evaluate(active, current: paused), .unavailable)
        XCTAssertEqual(evaluate(paused, current: paused), .paused)
        XCTAssertEqual(evaluate(resumed, current: resumed), .running(.connected))
        XCTAssertEqual(evaluate(active, current: resumed), .unavailable)
        XCTAssertEqual(evaluate(stopped, current: stopped), .unavailable)
        XCTAssertEqual(evaluate(resumed, current: stopped), .unavailable)
        XCTAssertEqual(evaluate(resumed, current: restarted), .unavailable)
        XCTAssertEqual(evaluate(restarted, current: restarted), .running(.connected))
    }

    func testLocalBroadcastRoleBlocksInputIndependentlyOfControllerRole() {
        XCTAssertEqual(Readiness.role, .localBroadcastViewOnly)
        XCTAssertTrue(Readiness.role.blocksInput)
        XCTAssertFalse(Readiness.Role.controller.blocksInput)
    }

    func testUnknownLifecycleCannotDecode() {
        XCTAssertThrowsError(try JSONDecoder().decode(Readiness.Lifecycle.self, from: Data("\"unknown\"".utf8)))
    }

    private func heartbeat(
        _ lifecycle: Readiness.Lifecycle, generation: UUID? = nil, updated: TimeInterval = 100
    ) -> Readiness.Heartbeat {
        .init(generation: generation ?? self.generation, revision: UUID(), lifecycle: lifecycle, updated: updated)
    }

    private func evaluate(
        _ snapshot: Readiness.Heartbeat?, current: Readiness.Heartbeat?,
        server: String = "connected", now: TimeInterval = 101
    ) -> Readiness {
        .evaluate(snapshot, current: current, server: server, now: now)
    }
}
