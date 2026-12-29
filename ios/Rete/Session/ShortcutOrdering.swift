import Foundation

/// Ordinary input coalesces up to a shortcut boundary. Each shortcut remains
/// one command, cancellable independently of physical releases ahead of it.
final class ShortcutOrdering<Event> {
    private let queue: DispatchQueue
    private let lock = NSRecursiveLock()
    private var pending: [Event] = []
    private var scheduled: UUID?
    private var immediate = false
    private var epoch = UUID()
    private var blocked: UUID?
    private var target = UUID()
    private var pendingTarget: UUID?

    // Fence queued and newly captured shortcuts before main receives host state.
    // Ordinary releases and the connection/permission block remain independent.
    func beginTargetNotice() -> UUID {
        lock.lock()
        defer { lock.unlock() }
        let token = UUID()
        pendingTarget = token
        target = UUID()
        return token
    }

    func finishTargetNotice(_ token: UUID) -> UUID? {
        lock.lock()
        defer { lock.unlock() }
        guard pendingTarget == token else { return nil }
        pendingTarget = nil
        target = UUID()
        return target
    }
    private let append: (inout [Event], Event) -> Void
    private let deliver: ([Event]) -> Void

    // Keep the new connection blocked until its hello resets the display.
    // A newer denial replaces this token before the main queue can restore it.
    func beginConnection() -> UUID {
        lock.lock()
        defer { lock.unlock() }
        clear()
        pendingTarget = nil
        let token = UUID()
        blocked = token
        return token
    }

    // Called on the notice reader before publishing the permission change to the UI.
    func permissionNotice(missing: Bool, cleanup: [Event]) -> UUID? {
        lock.lock()
        defer { lock.unlock() }
        if missing {
            let wasAllowed = blocked == nil
            blocked = UUID()
            clear()
            if wasAllowed { deliver(cleanup) }
        }
        return blocked
    }

    func restorePermission(_ token: UUID?) {
        lock.lock()
        defer { lock.unlock() }
        if let token, token == blocked { blocked = nil }
    }

    init(queue: DispatchQueue = DispatchQueue(label: "rete.input", qos: .userInteractive),
         append: @escaping (inout [Event], Event) -> Void,
         deliver: @escaping ([Event]) -> Void) {
        self.queue = queue
        self.append = append
        self.deliver = deliver
    }

    func send(_ events: [Event], now: Bool = true) {
        guard !events.isEmpty else { return }
        lock.lock()
        defer { lock.unlock() }
        guard blocked == nil else { return }
        for event in events { append(&pending, event) }
        guard scheduled == nil || (now && !immediate) else { return }
        let id = UUID()
        scheduled = id
        immediate = now
        let work = DispatchWorkItem {
            self.lock.lock()
            defer { self.lock.unlock() }
            guard self.scheduled == id else { return }
            let batch = self.takePending()
            if !batch.isEmpty { self.deliver(batch) }
        }
        if now { queue.async(execute: work) }
        else { queue.asyncAfter(deadline: .now() + .milliseconds(8), execute: work) }
    }

    // Called under lock. A scheduled flush must never consume input from
    // the far side of a shortcut or a clear.
    private func takePending() -> [Event] {
        scheduled = nil
        let batch = pending
        pending = []
        return batch
    }

    var currentTarget: UUID {
        lock.lock()
        defer { lock.unlock() }
        return target
    }

    func shortcut(_ events: [Event], for captured: UUID) {
        lock.lock()
        defer { lock.unlock() }
        guard blocked == nil, pendingTarget == nil, !events.isEmpty, captured == target else { return }
        let preceding = takePending()
        let original = epoch
        queue.async(execute: DispatchWorkItem {
            // Cancellation and the final command must have one ordering point.
            self.lock.lock()
            defer { self.lock.unlock() }
            if !preceding.isEmpty && original == self.epoch { self.deliver(preceding) }
            guard original == self.epoch, self.blocked == nil,
                  self.pendingTarget == nil, captured == self.target else { return }
            self.deliver(events)
        })
    }

    func cancelShortcuts() {
        lock.lock()
        target = UUID()
        lock.unlock()
    }

    // A flush already detached by shortcut() must finish before release or
    // fail its epoch check. Delivery callbacks may synchronously cancel.
    func retire(if release: () -> Bool) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard release() else { return false }
        clear()
        return true
    }

    func clear() {
        lock.lock()
        epoch = UUID()
        target = UUID()
        pending.removeAll()
        scheduled = nil
        lock.unlock()
    }
}
