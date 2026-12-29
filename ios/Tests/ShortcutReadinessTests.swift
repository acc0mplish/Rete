import Foundation
import XCTest
@testable import Rete

final class ShortcutReadinessTests: XCTestCase {
    private let display = ShortcutReadiness.Target(display: 0, name: "Internal")
    private let otherDisplay = ShortcutReadiness.Target(display: 1, name: "External")

    func testPrimaryKeyboardCtrlTabChecksPermissionWhileOpen() {
        var readiness = ShortcutReadiness()
        var missing = false
        func current() -> ShortcutReadiness.Target? {
            ShortcutReadiness.keyboardTarget(
                ShortcutReadiness.inputTarget(display, missingInput: missing),
                page: 0, selected: 0, open: true, foreground: true
            )
        }
        readiness.update(current())
        let tap = readiness.ticket
        func pressTab() -> [ShortcutReadiness.Key] {
            readiness.press("Tab", modifiers: ["ControlLeft"], ticket: tap, current: current())
        }
        XCTAssertTrue(readiness.allows(tap, current: current()))
        XCTAssertEqual(pressTab(), [
            .init(code: "ControlLeft", down: true), .init(code: "Tab", down: true),
            .init(code: "Tab", down: false), .init(code: "ControlLeft", down: false)
        ])
        missing = true
        XCTAssertFalse(readiness.allows(tap, current: current()))
        XCTAssertTrue(pressTab().isEmpty)
        readiness.update(current())
        missing = false
        readiness.update(current())
        XCTAssertFalse(readiness.allows(tap, current: current()))
        XCTAssertTrue(pressTab().isEmpty)
        XCTAssertTrue(readiness.allows(readiness.ticket, current: current()))
    }

    func testPrimaryKeyboardCancellationRetiresCallbacks() {
        var readiness = ShortcutReadiness()
        func current(_ selected: Int = 0, open: Bool = true, foreground: Bool = true) -> ShortcutReadiness.Target? {
            ShortcutReadiness.keyboardTarget(display, page: 0, selected: selected, open: open, foreground: foreground)
        }
        readiness.update(current())
        let tap = readiness.ticket
        XCTAssertFalse(readiness.allows(tap, current: current(1)))
        XCTAssertFalse(readiness.allows(tap, current: current(open: false)))
        XCTAssertFalse(readiness.allows(tap, current: current(foreground: false)))
        readiness.invalidate()
        readiness.update(current())
        XCTAssertFalse(readiness.allows(tap, current: current()))
        XCTAssertTrue(readiness.allows(readiness.ticket, current: current()))
    }

    func testMenuRechecksLiveTargetAndReleasesModifiersInOneBatch() {
        var target: ShortcutReadiness.Target? = display
        var foreground = true
        var open = true
        var batches: [[ShortcutReadiness.Key]] = []
        let menu = MenuShortcuts(current: {
            ShortcutReadiness.menuTarget(target, open: open, foreground: foreground)
        }, send: { batches.append($0) })
        menu.setVisible(true)
        let tap = menu.ticket
        let codes = ["KeyC", "ControlLeft"]
        foreground = false
        XCTAssertFalse(menu.dispatch(codes, ticket: tap))
        foreground = true
        open = false
        XCTAssertFalse(menu.dispatch(codes, ticket: tap))
        open = true
        target = otherDisplay
        XCTAssertFalse(menu.dispatch(codes, ticket: tap))
        target = nil
        XCTAssertFalse(menu.dispatch(codes, ticket: tap))
        menu.refresh()
        target = display
        menu.refresh()
        XCTAssertFalse(menu.dispatch(codes, ticket: tap))
        XCTAssertTrue(menu.dispatch(codes, ticket: menu.ticket))
        XCTAssertEqual(batches, [[
            .init(code: "ControlLeft", down: true), .init(code: "KeyC", down: true),
            .init(code: "KeyC", down: false), .init(code: "ControlLeft", down: false)
        ]])
    }

    func testMenuRetiresCallbacksOnPausePageExitAndClose() {
        let target = display
        let menu = MenuShortcuts(current: { target }, send: { _ in XCTFail("stale menu input") })
        menu.setVisible(true)
        let beforePause = menu.ticket
        menu.invalidate()
        menu.refresh()
        XCTAssertFalse(menu.dispatch(["KeyC"], ticket: beforePause))
        let beforeExit = menu.ticket
        menu.setVisible(false)
        menu.setVisible(true)
        XCTAssertFalse(menu.dispatch(["KeyC"], ticket: beforeExit))
        let beforeClose = menu.ticket
        XCTAssertTrue(menu.allows(beforeClose))
        menu.close()
        menu.setVisible(true)
        XCTAssertNil(menu.ticket)
        XCTAssertFalse(menu.dispatch(["KeyC"], ticket: beforeClose))
    }

    func testChordDeduplicatesAndReleasesInReverseWithinOneBatch() {
        var readiness = ShortcutReadiness()
        readiness.update(display)
        var received: [[ShortcutReadiness.Key]] = []
        let batch = readiness.chord(
            ["KeyC", "ControlLeft", "ShiftRight", "ControlLeft"],
            ticket: readiness.ticket, current: display
        )
        if !batch.isEmpty { received.append(batch) }
        XCTAssertEqual(received, [[
            .init(code: "ControlLeft", down: true),
            .init(code: "ShiftRight", down: true),
            .init(code: "KeyC", down: true),
            .init(code: "KeyC", down: false),
            .init(code: "ShiftRight", down: false),
            .init(code: "ControlLeft", down: false)
        ]])
    }

    func testSameDisplayAfterRestorationRequiresCurrentRevision() {
        var readiness = ShortcutReadiness()
        var target = display
        target.revision = UUID()
        readiness.update(target)
        let old = readiness.ticket
        target.revision = UUID()
        XCTAssertFalse(readiness.allows(old, current: target))
        readiness.update(target)
        XCTAssertFalse(readiness.allows(old, current: target))
        XCTAssertEqual(readiness.press("Tab", modifiers: [], ticket: readiness.ticket, current: target), [
            .init(code: "Tab", down: true), .init(code: "Tab", down: false)
        ])
    }

    func testLiveContextCanBlockBeforeObservationRefreshes() {
        var readiness = ShortcutReadiness()
        readiness.update(display)
        let tap = readiness.ticket
        XCTAssertTrue(readiness.chord(["KeyC"], ticket: tap, current: nil).isEmpty)
        XCTAssertTrue(readiness.chord(["KeyC"], ticket: tap, current: otherDisplay).isEmpty)
        let replacement = ShortcutReadiness.Target(display: 0, name: "Replacement")
        XCTAssertTrue(readiness.chord(["KeyC"], ticket: tap, current: replacement).isEmpty)
    }

    func testDelayedTapCannotRunAfterInvalidationAndReopeningSameTarget() {
        var readiness = ShortcutReadiness()
        readiness.update(display)
        let delayed = readiness.ticket
        readiness.invalidate()
        readiness.invalidate()
        XCTAssertTrue(readiness.chord(["MetaLeft"], ticket: delayed, current: display).isEmpty)
        readiness.update(display)
        XCTAssertTrue(readiness.chord(["MetaLeft"], ticket: delayed, current: display).isEmpty)
        XCTAssertEqual(readiness.chord(["MetaLeft"], ticket: readiness.ticket, current: display).count, 2)
    }

    func testTargetReplacementAndPermissionLossRetireTickets() {
        var readiness = ShortcutReadiness()
        readiness.update(display)
        let initial = readiness.ticket
        readiness.update(display)
        XCTAssertEqual(readiness.ticket, initial)
        readiness.update(otherDisplay)
        let replacement = readiness.ticket
        XCTAssertFalse(readiness.allows(initial, current: otherDisplay))
        readiness.update(nil)
        XCTAssertNil(readiness.ticket)
        readiness.update(otherDisplay)
        XCTAssertFalse(readiness.allows(replacement, current: otherDisplay))
    }

    func testSameNameDisplayIdentity() {
        let screen = DisplayInfo(index: 0, name: "Desk", width: 800, height: 600, primary: true)
        func changed(_ next: DisplayInfo) -> Bool {
            ShortcutReadiness.displayChanged(from: 0, in: [screen], to: 0, in: [next])
        }
        XCTAssertFalse(changed(screen))
        var width = screen, height = screen, primary = screen
        width.width += 1
        height.height += 1
        primary.primary.toggle()
        XCTAssertTrue(changed(width))
        XCTAssertTrue(changed(height))
        XCTAssertTrue(changed(primary))
    }

    func testInvalidSavedCodesProduceNoEvents() {
        var readiness = ShortcutReadiness()
        readiness.update(display)
        for codes in [[], ["mouse:left"], ["A", "B", "C", "D", "E"]] {
            XCTAssertTrue(readiness.chord(codes, ticket: readiness.ticket, current: display).isEmpty)
        }
    }
}
