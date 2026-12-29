import Foundation
import Observation

struct ShortcutReadiness {
    struct Target: Equatable {
        let display: Int
        let name: String?
        var revision: UUID? = nil
    }

    struct Ticket: Equatable {
        fileprivate let generation: UUID
        fileprivate let target: Target
    }

    struct Key: Equatable {
        let code: String
        let down: Bool
    }

    static let maxKeys = 4
    private static let modifiers: Set<String> = [
        "ControlLeft", "ControlRight", "ShiftLeft", "ShiftRight",
        "AltLeft", "AltRight", "MetaLeft", "MetaRight"
    ]

    private(set) var generation = UUID()
    private(set) var ticket: Ticket?

    static func displayChanged(from index: Int, in displays: [DisplayInfo],
                               to next: Int, in updated: [DisplayInfo]) -> Bool {
        index != next || displays.first { $0.index == index } != updated.first { $0.index == next }
    }

    static func inputTarget(_ target: Target, missingInput: Bool) -> Target? {
        missingInput ? nil : target
    }

    static func keyboardTarget(_ target: Target?, page: Int, selected: Int,
                               open: Bool, foreground: Bool) -> Target? {
        open && foreground && page == selected ? target : nil
    }

    static func menuTarget(_ target: Target?, open: Bool, foreground: Bool) -> Target? {
        open && foreground ? target : nil
    }

    mutating func update(_ target: Target?) {
        guard target != ticket?.target else { return }
        invalidate()
        if let target { ticket = Ticket(generation: generation, target: target) }
    }

    mutating func invalidate() {
        generation = UUID()
        ticket = nil
    }

    func allows(_ captured: Ticket?, current: Target?) -> Bool {
        guard let captured else { return false }
        return captured == ticket && captured.target == current
    }

    func chord(_ codes: [String], ticket: Ticket?, current: Target?) -> [Key] {
        guard allows(ticket, current: current), Self.valid(codes) else { return [] }
        var seen = Set<String>()
        let ordered = Self.ordered(codes).filter { seen.insert($0).inserted }
        return Self.batch(ordered)
    }

    func press(_ code: String, modifiers: [String], ticket: Ticket?, current: Target?) -> [Key] {
        guard allows(ticket, current: current) else { return [] }
        return Self.batch(modifiers + [code])
    }

    private static func batch(_ codes: [String]) -> [Key] {
        codes.map { Key(code: $0, down: true) } +
            codes.reversed().map { Key(code: $0, down: false) }
    }

    static func valid(_ codes: [String]) -> Bool {
        (1...maxKeys).contains(codes.count) && codes.allSatisfy(isKey)
    }

    static func isKey(_ code: String) -> Bool {
        (1...32).contains(code.count) && code.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber) }
    }

    static func ordered(_ codes: [String]) -> [String] {
        codes.filter { modifiers.contains($0) } + codes.filter { !modifiers.contains($0) }
    }
}

@Observable final class MenuShortcuts {
    typealias Ticket = ShortcutReadiness.Ticket
    private let current: () -> ShortcutReadiness.Target?
    private let send: ([ShortcutReadiness.Key]) -> Void
    private var readiness = ShortcutReadiness()
    private var visible = false
    private var closed = false

    init(current: @escaping () -> ShortcutReadiness.Target?, send: @escaping ([ShortcutReadiness.Key]) -> Void) {
        self.current = current
        self.send = send
    }

    var ticket: Ticket? { readiness.ticket }

    func setVisible(_ value: Bool) {
        visible = value
        refresh()
    }

    func refresh() {
        let target = visible && !closed ? current() : nil
        if target != ticket?.target { readiness.update(target) }
    }

    func invalidate() {
        if ticket != nil { readiness.invalidate() }
    }

    func close() {
        closed = true
        invalidate()
    }

    func allows(_ captured: Ticket?) -> Bool {
        readiness.allows(captured, current: current())
    }

    func dispatch(_ codes: [String], ticket: Ticket?) -> Bool {
        let keys = readiness.chord(codes, ticket: ticket, current: current())
        guard !keys.isEmpty else { return false }
        send(keys)
        return true
    }
}
