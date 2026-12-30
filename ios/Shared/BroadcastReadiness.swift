import Foundation

enum BroadcastReadiness: Equatable {
    enum Role: Equatable {
        case controller
        case localBroadcastViewOnly

        var blocksInput: Bool { self == .localBroadcastViewOnly }
    }

    enum Lifecycle: String, Codable {
        case starting, running, paused, stopped
    }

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

    enum Relay: String {
        case connecting, connected, disconnected
    }

    struct Heartbeat: Codable, Equatable {
        let generation: UUID
        let revision: UUID
        let lifecycle: Lifecycle
        let updated: TimeInterval
    }

    static let heartbeatInterval: TimeInterval = 2
    static let role = Role.localBroadcastViewOnly

    case unavailable
    case paused
    case running(Relay)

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
