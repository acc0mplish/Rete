import Foundation

enum BroadcastReadiness: Equatable {
    enum Role: Equatable {
        case controller
        case localBroadcastViewOnly

        var blocksInput: Bool { self == .localBroadcastViewOnly }
    }

    enum Lifecycle: String, Codable { case starting, running, paused, stopped }

    final class Session {
        let generation: UUID
        private(set) var lifecycle: Lifecycle = .starting

        init(generation: UUID) { self.generation = generation }

        var active: Bool { lifecycle == .running || lifecycle == .paused }

        func start(observe: () -> Void, reconcile: () -> Void, publish: () -> Void) -> Bool {
            guard lifecycle == .starting else { return false }
            observe()
            reconcile()
            guard lifecycle == .starting else { return false }
            lifecycle = .running
            publish()
            reconcile()
            return active
        }

        func setPaused(_ paused: Bool) -> Bool {
            guard active else { return false }
            lifecycle = paused ? .paused : .running
            return true
        }

        func stop(requestedBy target: UUID?) -> Bool {
            guard target == generation, lifecycle != .stopped else { return false }
            lifecycle = .stopped
            return true
        }
    }

    enum Relay: String { case connecting, connected, disconnected }

    struct Heartbeat: Codable, Equatable {
        let generation, revision: UUID
        let lifecycle: Lifecycle
        let updated: TimeInterval
    }

    static let heartbeatInterval: TimeInterval = 2
    static let role = Role.localBroadcastViewOnly

    case unavailable, paused, running(Relay)

    final class AppReader {
        private let lock = NSLock()
        private let current: () -> Heartbeat?
        private let now: () -> TimeInterval
        private var lastClock: TimeInterval
        private var watermark: TimeInterval
        private var seen = Set<UUID>()
        private var candidate: Heartbeat?
        private var needsBaseline = true

        init(now: @escaping () -> TimeInterval = { Date().timeIntervalSince1970 },
             current: @escaping () -> Heartbeat?) {
            self.current = current
            self.now = now
            let launch = now()
            lastClock = launch
            watermark = launch
            if let initial = current() {
                seen.insert(initial.revision)
                needsBaseline = false
            }
        }

        func readiness(_ h: Heartbeat?, server: String) -> BroadcastReadiness {
            lock.lock()
            defer { lock.unlock() }
            let live = current()
            let clock = now()
            guard clock.isFinite else {
                candidate = nil
                return .unavailable
            }
            if clock < lastClock || !lastClock.isFinite {
                watermark = clock
                candidate = nil
                needsBaseline = true
            }
            lastClock = clock
            guard let live else {
                candidate = nil
                return .unavailable
            }
            if live != candidate {
                candidate = nil
                let unseen = seen.insert(live.revision).inserted
                guard BroadcastReadiness.matchingHeartbeat(live, current: live, now: clock) != nil else {
                    return .unavailable
                }
                if needsBaseline {
                    guard h == live else { return .unavailable }
                    needsBaseline = false
                    watermark = max(watermark, live.updated)
                    return .unavailable
                }
                guard unseen, live.updated > watermark else { return .unavailable }
                watermark = live.updated
                candidate = live
            }
            return BroadcastReadiness.evaluate(h, current: live, server: server, now: clock)
        }
    }

    static func matchingHeartbeat(
        _ snapshot: Heartbeat?, current: Heartbeat?, now: TimeInterval
    ) -> Heartbeat? {
        guard let snapshot, snapshot == current, now.isFinite,
              snapshot.updated.isFinite, snapshot.updated > 0 else { return nil }
        let age = now - snapshot.updated
        return age >= 0 && age < heartbeatInterval * 3 ? snapshot : nil
    }

    static func evaluate(
        _ snapshot: Heartbeat?, current: Heartbeat?, server: String, now: TimeInterval
    ) -> Self {
        guard let snapshot = matchingHeartbeat(snapshot, current: current, now: now),
              let relay = Relay(rawValue: server) else { return .unavailable }
        switch snapshot.lifecycle {
        case .starting, .stopped: return .unavailable
        case .paused: return .paused
        case .running: return .running(relay)
        }
    }
}
