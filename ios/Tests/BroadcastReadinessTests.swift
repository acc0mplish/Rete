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
        func reconcile() {
            if session.stop(requestedBy: pending) { finishes += 1 }
        }
        var queuedNotification: (() -> Void)?
        let started = session.start(observe: {
            queuedNotification = reconcile
        }, reconcile: reconcile, publish: {
            XCTAssertNotNil(queuedNotification)
            pending = generation
        })
        XCTAssertFalse(started)
        XCTAssertEqual(finishes, 1)
        queuedNotification?()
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
