import Foundation

struct ManagedBroadcastReport: Encodable {
    struct Binding {
        let organizationId: String
        let siteId: String
        let deviceId: String
        let generation: Int64
        let observationEpoch: Int64
    }

    private enum Role: String, Encodable { case controller, share }
    private enum Phase: String, Encodable { case starting, running, paused, stopped, unknown }
    private enum CodingKeys: String, CodingKey {
        case organizationId, siteId, deviceId, generation, observationEpoch, sequence
        case platform, role, shareGeneration, phase
    }

    private let organizationId: String
    private let siteId: String
    private let deviceId: String
    private let generation: Int64
    private let observationEpoch: Int64
    private let sequence: Int64
    private let platform = "ios"
    private let role: Role
    private let shareGeneration: Int64?
    private let phase: Phase?

    private init?(binding: Binding, sequence: Int64, role: Role, shareGeneration: Int64?, phase: Phase?) {
        guard [binding.organizationId, binding.siteId, binding.deviceId].allSatisfy(Self.validIdentifier),
              [binding.generation, binding.observationEpoch, sequence].allSatisfy(Self.positiveSafeInteger),
              shareGeneration.map(Self.positiveSafeInteger) ?? true else { return nil }
        organizationId = binding.organizationId
        siteId = binding.siteId
        deviceId = binding.deviceId
        generation = binding.generation
        observationEpoch = binding.observationEpoch
        self.sequence = sequence
        self.role = role
        self.shareGeneration = shareGeneration
        self.phase = phase
    }

    static func controller(binding: Binding, sequence: Int64) -> Self? {
        Self(binding: binding, sequence: sequence, role: .controller, shareGeneration: nil, phase: nil)
    }

    // The caller supplies the registry's numeric binding for the current local session.
    static func share(
        binding: Binding, sequence: Int64, shareGeneration: Int64,
        session: BroadcastReadiness.Session?, snapshot: BroadcastReadiness.Heartbeat?,
        current: BroadcastReadiness.Heartbeat?, now: TimeInterval
    ) -> Self? {
        Self(binding: binding, sequence: sequence, role: .share, shareGeneration: shareGeneration,
             phase: sharePhase(session: session, snapshot: snapshot, current: current, now: now))
    }

    private static func sharePhase(
        session: BroadcastReadiness.Session?, snapshot: BroadcastReadiness.Heartbeat?,
        current: BroadcastReadiness.Heartbeat?, now: TimeInterval
    ) -> Phase {
        guard let session else { return .unknown }
        switch session.lifecycle {
        case .stopped: return .stopped
        case .starting: return .starting
        case .running, .paused:
            guard let heartbeat = BroadcastReadiness.matchingHeartbeat(snapshot, current: current, now: now),
                  heartbeat.generation == session.generation,
                  heartbeat.lifecycle == session.lifecycle else { return .unknown }
            return session.lifecycle == .paused ? .paused : .running
        }
    }

    private static func positiveSafeInteger(_ value: Int64) -> Bool {
        (1...9_007_199_254_740_991).contains(value)
    }

    private static func validIdentifier(_ value: String) -> Bool {
        func alphanumeric(_ byte: UInt8) -> Bool {
            (48...57).contains(byte) || (65...90).contains(byte) || (97...122).contains(byte)
        }
        let bytes = value.utf8
        guard bytes.count <= 128, let first = bytes.first, alphanumeric(first) else { return false }
        return bytes.allSatisfy { alphanumeric($0) || [45, 46, 58, 95].contains($0) }
    }
}
