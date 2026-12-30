import Foundation
import Observation

// Main-thread display state. Keyboard visibility only changes the revision.
@Observable final class ShortcutTarget {
    private var requested: Int?
    private var revision = UUID()
    @ObservationIgnored private var held = Set<String>()

    private var displayPresent: Bool

    init(displayPresent: Bool = true) {
        self.displayPresent = displayPresent
    }

    static func displayIndex(_ event: JSON) -> Int { event.int("current") ?? -1 }

    var current: UUID? { requested == nil && displayPresent ? revision : nil }

    func didApplyNotice(_ token: UUID, sender: InputSender) {
        if let fresh = sender.finishTargetNotice(token) { revision = fresh }
    }

    func cancel(_ sender: InputSender) {
        sender.cancelShortcuts()
        revision = sender.currentTarget
    }

    // Preferences and host capabilities can resolve to the same effective mode.
    static func applyGestureMode(_ preference: String, phone: Bool, multitouch: Bool,
                                 gestures: Gestures, retire: () -> Void) -> Bool {
        let next = Gestures.sessionMode(preference, phone: phone, multitouch: multitouch)
        guard gestures.mode != next else { return false }
        retire()
        gestures.mode = next
        return true
    }

    func reset(_ sender: InputSender, index: Int = -1, displays: [DisplayInfo] = []) {
        displayPresent = listed(index, in: displays)
        requested = nil
        retireInput(sender)
    }

    func retireInput(_ sender: InputSender) {
        sender.clear()
        held.removeAll()
        revision = sender.currentTarget
    }

    private func listed(_ index: Int, in displays: [DisplayInfo]) -> Bool {
        let matches = displays.filter { $0.index == index }
        return index >= 0 && matches.count == 1 && matches[0].width > 0 && matches[0].height > 0
    }

    func select(_ index: Int, from display: Int, in displays: [DisplayInfo], sender: InputSender,
                release: () -> Bool, select: () -> Bool) {
        guard listed(index, in: displays) else { return }
        let previous = requested
        guard previous != nil || index != display else { return }
        requested = index
        if previous == nil {
            // Keep queued cleanup intact if the host command cannot be issued.
            guard sender.retire(if: release) else {
                requested = nil
                return
            }
            held.removeAll()
        }
        revision = sender.currentTarget
        if !select() { requested = previous }
    }

    func receive(_ next: Int, in updated: [DisplayInfo], from index: Int,
                 in displays: [DisplayInfo], sender: InputSender) {
        if let requested {
            guard listed(next, in: updated),
                  requested == next || !updated.contains(where: { $0.index == requested }) else { return }
        } else if !listed(next, in: updated) || !displayPresent {
            reset(sender, index: next, displays: updated)
            return
        } else if !ShortcutReadiness.displayChanged(from: index, in: displays, to: next, in: updated) {
            return
        } else if index == next, let before = displays.first(where: { $0.index == index }),
                  let after = updated.first(where: { $0.index == next }),
                  before.name == after.name, before.primary == after.primary {
            // Resize cancels stale shortcuts without dropping physical releases.
            cancel(sender)
            return
        }
        reset(sender, index: next, displays: updated)
    }

    func system(_ action: SystemAction, sender: InputSender) {
        guard let revision = current else { return }
        sender.shortcut([Input.system(action)], for: revision)
    }

    func allowsShortcut(_ events: [JSON]) -> Bool {
        current != nil && !events.contains { event in
            guard let code = event.str("code") else { return false }
            return held.contains("key:\(code)")
        }
    }

    func filter(_ events: [JSON]) -> [JSON] {
        guard current != nil else { return [] }
        return events.filter { event in
            switch event.str("type") {
            case "releaseAll": held.removeAll()
            case "key", "mouseButton":
                let id = event.str("code").map { "key:\($0)" } ?? "button:\(event.str("button") ?? "")"
                if !event.bool("down") { return held.remove(id) != nil }
                held.insert(id)
            case "touch":
                guard let number = event.int("id") else { return false }
                let id = "touch:\(number)"
                switch event.str("phase") {
                case "down": held.insert(id)
                case "move": return held.contains(id)
                default: return held.remove(id) != nil
                }
            default: break
            }
            return true
        }
    }
}
