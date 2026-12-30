import Foundation
import XCTest
@testable import Rete

final class ShortcutDeliveryTests: XCTestCase {
    func testKeyboardCloseAndBackgroundPreserveCleanupButDropQueuedChords() {
        let input = ShortcutDeliveryFixture()
        input.send([Input.key("ControlLeft", true)])
        input.drain(in: self)
        let beforeClose = input.readiness.ticket
        input.withPausedDelivery {
            input.tap(beforeClose)
            input.keyboardOpen = false
            input.tap(beforeClose)
            input.cancel()
            input.send([Input.key("ControlLeft", false)], now: false)
        }
        input.drain(in: self)
        XCTAssertEqual(input.batches, ["0: ControlLeft down", "0: ControlLeft up"])

        input.keyboardOpen = true
        input.refresh()
        input.tap(beforeClose)
        input.send([Input.key("ShiftLeft", true)])
        input.drain(in: self)
        let beforeBackground = input.readiness.ticket
        input.withPausedDelivery {
            input.tap(beforeBackground)
            input.foreground = false
            input.tap(beforeBackground)
            input.cancel()
            input.send([Input.key("ShiftLeft", false)])
            input.send([Input.releaseAll()])
        }
        input.drain(in: self)
        input.foreground = true
        input.refresh()
        input.tap(beforeBackground)
        input.tap(input.readiness.ticket)
        input.drain(in: self)
        XCTAssertEqual(input.batches, [
            "0: ControlLeft down", "0: ControlLeft up", "0: ShiftLeft down",
            "0: ShiftLeft up, releaseAll", ShortcutDeliveryFixture.chord(on: 0)
        ])
    }

    func testRevocationFencesKeyboardBeforeNoticeReachesReadinessAndCleanupStaysOnOriginalDisplay() {
        let input = ShortcutDeliveryFixture()
        input.send([Input.key("ShiftLeft", true)])
        input.drain(in: self)
        let beforeRevocation = input.readiness.ticket
        input.withPausedDelivery {
            input.tap(beforeRevocation)
            _ = input.sender.permissionNotice(missing: true, cleanup: [Input.releaseAll()])
            input.tap(beforeRevocation)
            input.missingInput = true
            input.target.retireInput(input.sender)
            input.refresh()
        }
        input.drain(in: self)
        XCTAssertEqual(input.batches, ["0: ShiftLeft down", "0: releaseAll"])

        // Model a host-confirmed target change while input is still blocked.
        input.receive(display: 1, displays: input.displays)
        let restored = input.sender.permissionNotice(missing: false, cleanup: [])
        input.target.retireInput(input.sender)
        input.missingInput = false
        input.sender.restorePermission(restored)
        input.refresh()
        input.send([Input.key("ShiftLeft", false)])
        input.tap(beforeRevocation)
        input.tap(input.readiness.ticket)
        input.drain(in: self)
        XCTAssertEqual(input.batches, [
            "0: ShiftLeft down", "0: releaseAll", ShortcutDeliveryFixture.chord(on: 1)
        ])
    }
}

// The sender's delivery closure is the synthetic transport boundary. Its route
// is the display confirmed by the fixture, and may differ from a callback's ticket.
final class ShortcutDeliveryFixture {
    private let queue = DispatchQueue(label: "rete.tests.shortcut-delivery")
    let target = ShortcutTarget()
    private let recorder = ShortcutDeliveryRecorder()
    let sender: InputSender
    private(set) var displays = (0...1).map {
        DisplayInfo(index: $0, name: "Desk", width: 800, height: 600, primary: $0 == 0)
    }

    private var display = 0
    private(set) var readiness = ShortcutReadiness()
    var keyboardOpen = true
    var foreground = true
    var missingInput = false
    var page = 0

    init() {
        let output = recorder
        sender = InputSender(queue: queue, append: Input.append) { output.record($0) }
        target.reset(sender, index: display, displays: displays)
        refresh()
    }

    private func keyboardTarget(page callbackPage: Int) -> ShortcutReadiness.Target? {
        let displayTarget = target.current.map { revision in
            ShortcutReadiness.Target(
                display: display, name: displays.first { $0.index == display }?.name, revision: revision
            )
        }
        return ShortcutReadiness.keyboardTarget(
            displayTarget.flatMap { ShortcutReadiness.inputTarget($0, missingInput: missingInput) },
            page: callbackPage, selected: page, open: keyboardOpen, foreground: foreground
        )
    }

    func refresh() {
        let current = keyboardTarget(page: page)
        readiness.update(current)
    }

    func tap(_ ticket: ShortcutReadiness.Ticket?, page: Int = 0, key: String = "Tab") {
        let events = readiness.chord(["AltLeft", key], ticket: ticket, current: keyboardTarget(page: page))
            .map { Input.key($0.code, $0.down) }
        guard let revision = target.current, target.allowsShortcut(events) else { return }
        sender.shortcut(events, for: revision)
    }

    func send(_ events: [JSON], now: Bool = true) {
        sender.send(target.filter(events), now: now)
    }

    func cancel() {
        target.cancel(sender)
        readiness.invalidate()
    }

    func receive(display next: Int, displays updated: [DisplayInfo]) {
        target.receive(next, in: updated, from: display, in: displays, sender: sender)
        display = next
        displays = updated
        recorder.route(to: next)
    }

    func withPausedDelivery(_ work: () -> Void) {
        queue.suspend()
        defer { queue.resume() }
        work()
    }

    func drain(in test: XCTestCase) {
        // A synchronous barrier alone can overtake send(now: false)'s 8 ms timer.
        let drained = test.expectation(description: "Delayed input queue drained")
        queue.asyncAfter(deadline: .now() + .milliseconds(40)) { drained.fulfill() }
        test.wait(for: [drained], timeout: 5)
        queue.sync {}
    }

    var batches: [String] { recorder.batches }

    static func chord(on display: Int) -> String {
        "\(display): AltLeft down, Tab down, Tab up, AltLeft up"
    }
}

private final class ShortcutDeliveryRecorder {
    private let lock = NSLock()
    private var display = 0
    private var received: [String] = []

    func route(to next: Int) {
        lock.lock()
        defer { lock.unlock() }
        display = next
    }

    func record(_ events: [JSON]) {
        lock.lock()
        defer { lock.unlock() }
        let transitions = events.map { event -> String in
            let type = event.str("type") ?? "<missing type>"
            guard type == "key" else { return type }
            guard let code = event.str("code"), let down = event["down"] as? Bool else {
                return "<malformed key>"
            }
            return "\(code) \(down ? "down" : "up")"
        }
        received.append("\(display): \(transitions.joined(separator: ", "))")
    }

    var batches: [String] {
        lock.lock()
        defer { lock.unlock() }
        return received
    }
}
