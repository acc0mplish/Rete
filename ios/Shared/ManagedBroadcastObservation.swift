import Foundation

// Owned by one serialized publisher. The caller supplies trusted registration
// and ordering values and receives only the encoded report's allowlisted data.
final class ManagedBroadcastObservation {
    private let binding: ManagedBroadcastReport.Binding
    private let shareGeneration: Int64
    private let receive: (ManagedBroadcastReport) -> Void
    private var sequence: Int64
    private var generation: UUID?
    private var stopped = false

    init(binding: ManagedBroadcastReport.Binding, shareGeneration: Int64, firstSequence: Int64,
         receive: @escaping (ManagedBroadcastReport) -> Void) {
        self.binding = binding
        self.shareGeneration = shareGeneration
        self.sequence = firstSequence
        self.receive = receive
    }

    func publish(session: BroadcastReadiness.Session, snapshot: BroadcastReadiness.Heartbeat?,
                 current: BroadcastReadiness.Heartbeat?, now: TimeInterval) {
        guard !stopped, generation == nil || generation == session.generation,
              let snapshot, snapshot == current, snapshot.generation == session.generation,
              snapshot.lifecycle == session.lifecycle,
              let report = ManagedBroadcastReport.share(
                binding: binding, sequence: sequence, shareGeneration: shareGeneration,
                session: session, snapshot: snapshot, current: current, now: now
              ) else { return }
        generation = session.generation
        stopped = session.lifecycle == .stopped
        // The report initializer caps sequence at JavaScript's safe integer bound.
        sequence += 1
        receive(report)
    }
}
