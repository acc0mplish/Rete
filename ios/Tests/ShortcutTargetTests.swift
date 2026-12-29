import Foundation
import XCTest
@testable import Rete

final class ShortcutTargetTests: XCTestCase {
    private let screens = (0...2).map {
        DisplayInfo(index: $0, name: "Screen \($0)", width: 800, height: 600, primary: $0 == 0)
    }

    func testPermissionLossDropsPendingAndDetachedInputAcrossRestore() {
        for detached in [false, true] {
            let queue = DispatchQueue(label: "test.permission.loss")
            var delivered: [JSON] = []
            let sender = InputSender(queue: queue, append: Input.append) { delivered += $0 }
            let target = ShortcutTarget()
            target.reset(sender, index: 0, displays: screens)
            sender.send(target.filter([Input.key("KeyA", true)]))
            queue.sync {}
            queue.suspend()
            let old = sender.currentTarget
            sender.send(target.filter([Input.key("KeyA", false), Input.key("KeyB", true),
                                       Input.button("left", true), Input.move(1, 2)]))
            if detached { sender.shortcut([Input.text("old")], for: old) }
            sender.send(target.filter([Input.touch(3, "down", 0, 0)]), now: false)
            _ = sender.permissionNotice(missing: true, cleanup: [Input.releaseAll()])
            target.retireInput(sender)
            let token = sender.permissionNotice(missing: false, cleanup: [])
            _ = sender.permissionNotice(missing: true, cleanup: [Input.releaseAll()])
            sender.restorePermission(token)
            let currentToken = sender.permissionNotice(missing: false, cleanup: [])
            sender.send([Input.key("KeyC", true)])
            sender.shortcut([Input.text("blocked")], for: sender.currentTarget)
            target.retireInput(sender)
            sender.restorePermission(currentToken)
            XCTAssertTrue(target.filter([Input.key("KeyB", false), Input.button("left", false),
                                         Input.touch(3, "move", 1, 1)]).isEmpty)
            sender.shortcut([Input.text("stale")], for: old)
            sender.send(target.filter([Input.text("fresh")]))
            let flushed = expectation(description: "Delayed input drained")
            queue.asyncAfter(deadline: .now() + .milliseconds(30)) { flushed.fulfill() }
            queue.resume()
            wait(for: [flushed], timeout: 1)
            queue.sync {}
            XCTAssertEqual(delivered.compactMap { $0.str("type") }, ["key", "releaseAll", "text"])
            XCTAssertEqual(delivered.last?.str("text"), "fresh")
        }
    }

    func testQueuedSystemActionRequiresCurrentPermissionAndDisplay() {
        let queue = DispatchQueue(label: "test.system")
        var delivered: [JSON] = []
        let sender = InputSender(queue: queue, append: Input.append) { delivered += $0 }
        let target = ShortcutTarget()
        target.reset(sender, index: 0, displays: screens)
        queue.suspend()
        sender.send(target.filter([Input.key("KeyA", true)]))
        target.system(.home, sender: sender)
        target.cancel(sender)
        sender.send(target.filter([Input.key("KeyA", false)]))
        queue.resume()
        queue.sync {}
        XCTAssertEqual(delivered.compactMap { $0.str("type") }, ["key", "key"])
        XCTAssertEqual(delivered.map { $0.bool("down") }, [true, false])

        queue.suspend()
        target.system(.lockScreen, sender: sender)
        target.reset(sender)
        target.system(.home, sender: sender)
        target.reset(sender, index: 0, displays: screens)
        target.system(.back, sender: sender)
        queue.resume()
        queue.sync {}
        XCTAssertEqual(delivered.compactMap { $0.str("action") }, ["back"])
    }

    func testReopenWaitsForLatestExplicitListedDisplay() {
        let target = ShortcutTarget()
        let sender = InputSender(append: Input.append) { _ in XCTFail("unexpected input") }
        var readiness = ShortcutReadiness()
        var calls: [String] = []
        func open(_ index: Int) {
            readiness.update(target.current.map {
                .init(display: index, name: screens[index].name, revision: $0)
            })
        }
        func request(_ index: Int) {
            target.select(index, from: 0, in: screens, sender: sender, release: {
                calls.append("release")
                return true
            }, select: {
                calls.append("select \(index)")
                return true
            })
        }
        func reopen(_ index: Int) {
            readiness.invalidate()
            target.cancel(sender)
            open(index)
            XCTAssertNil(readiness.ticket)
        }
        target.reset(sender, index: 0, displays: screens)
        target.cancel(sender)
        open(0)
        let old = readiness.ticket
        XCTAssertNotNil(old)
        request(1)
        reopen(0)
        request(1)
        target.receive(0, in: screens, from: 0, in: screens, sender: sender)
        reopen(0)
        request(2)
        target.receive(1, in: screens, from: 0, in: screens, sender: sender)
        reopen(1)
        target.receive(2, in: [], from: 1, in: screens, sender: sender)
        reopen(2)
        target.receive(2, in: screens, from: 2, in: [], sender: sender)
        open(2)
        XCTAssertNotNil(readiness.ticket)
        XCTAssertNotEqual(old, readiness.ticket)
        XCTAssertEqual(target.current, sender.currentTarget)
        XCTAssertEqual(calls, ["release", "select 1", "select 1", "select 2"])
    }

    func testReselectOriginalWhilePendingRequiresItsOwnConfirmation() {
        let target = ShortcutTarget()
        let sender = InputSender(append: Input.append) { _ in }
        target.reset(sender, index: 0, displays: screens)
        target.select(1, from: 0, in: screens, sender: sender, release: { true }, select: { true })
        target.select(0, from: 0, in: screens, sender: sender, release: { XCTFail(); return false }, select: { true })
        target.receive(1, in: screens, from: 0, in: screens, sender: sender)
        XCTAssertNil(target.current)
        target.receive(0, in: screens, from: 1, in: screens, sender: sender)
        XCTAssertNotNil(target.current)
    }

    func testSwitchDropsDetachedPointerAndPendingMotionAndRejectsLateUps() {
        let queue = DispatchQueue(label: "test.display")
        var commands: [[String]] = []
        let sender = InputSender(queue: queue, append: Input.append) {
            commands.append($0.compactMap { $0.str("type") })
        }
        let target = ShortcutTarget()
        target.reset(sender, index: 0, displays: screens)
        target.cancel(sender)
        let down = [Input.button("left", true), Input.touch(3, "down", 0, 0), Input.key("KeyA", true)]
        let up = [Input.button("left", false), Input.touch(3, "up", 0, 0), Input.key("KeyA", false)]
        queue.suspend()
        sender.send(target.filter(down))
        sender.shortcut([Input.text("old")], for: sender.currentTarget)
        sender.send(target.filter([Input.move(0, 0), Input.delta(1, 2), Input.wheel(1, 2)]))
        target.select(1, from: 0, in: screens, sender: sender, release: { true }, select: { true })
        XCTAssertTrue(target.filter(down).isEmpty)
        target.receive(1, in: screens, from: 0, in: screens, sender: sender)
        XCTAssertTrue(target.filter(up + [Input.touch(3, "move", 0, 0)]).isEmpty)
        sender.send(target.filter(down))
        target.cancel(sender)
        sender.send(target.filter(up))
        queue.resume()
        queue.sync {}
        XCTAssertEqual(commands, [["mouseButton", "touch", "key", "mouseButton", "touch", "key"]])
    }

    func testHeldMainKeyRejectsWholeShortcutUntilRelease() {
        let target = ShortcutTarget(displayPresent: false)
        let sender = InputSender(append: Input.append) { _ in XCTFail("unexpected input") }
        target.reset(sender, index: 0, displays: screens)
        var readiness = ShortcutReadiness()
        let display = ShortcutReadiness.Target(display: 0, name: screens[0].name, revision: target.current)
        readiness.update(display)
        for (modifier, main) in [("MetaLeft", "KeyD"), ("AltLeft", "Tab")] {
            let chord = readiness.chord([modifier, main], ticket: readiness.ticket, current: display)
                .map { Input.key($0.code, $0.down) }
            XCTAssertEqual(chord.count, 4)
            XCTAssertEqual(target.filter([Input.key(main, true)]).count, 1)
            XCTAssertFalse(target.allowsShortcut(chord))
            XCTAssertFalse(target.allowsShortcut(chord + [Input.move(0, 0), Input.button("left", true)]))
            XCTAssertEqual(target.filter([Input.key(main, false)]).count, 1)
            XCTAssertTrue(target.allowsShortcut(chord))
        }
    }

    func testResizeKeepsDetachedAndLateReleasesButCancelsShortcut() {
        for queued in [true, false] {
            let target = ShortcutTarget()
            let queue = DispatchQueue(label: "test.resize")
            var delivered: [JSON] = []
            let sender = InputSender(queue: queue, append: Input.append) { delivered.append(contentsOf: $0) }
            target.reset(sender, index: 0, displays: screens)
            target.cancel(sender)
            let up = [Input.key("KeyD", false), Input.button("left", false)]
            XCTAssertEqual(target.filter([Input.key("KeyD", true), Input.button("left", true)]).count, 2)
            queue.suspend()
            if queued { sender.send(target.filter(up)) }
            sender.shortcut([Input.text("old")], for: sender.currentTarget)
            var resized = screens
            resized[0].width += 100
            target.receive(0, in: resized, from: 0, in: screens, sender: sender)
            if !queued { sender.send(target.filter(up)) }
            let flushed = expectation(description: "Delayed input drained")
            queue.asyncAfter(deadline: .now() + .milliseconds(30)) { flushed.fulfill() }
            queue.resume()
            wait(for: [flushed], timeout: 1)
            queue.sync {}
            XCTAssertEqual(delivered.compactMap { $0.str("type") }, ["key", "mouseButton"])
            XCTAssertTrue(delivered.allSatisfy { !$0.bool("down") })
            XCTAssertTrue(target.filter(up).isEmpty)
        }
    }

    func testRemovedRequestRecoversWithoutRevivingOldInputOrRequestingMissingScreen() {
        let target = ShortcutTarget()
        let sender = InputSender(append: Input.append) { _ in }
        target.reset(sender, index: 0, displays: screens)
        target.cancel(sender)
        let old = target.current
        XCTAssertEqual(target.filter([Input.key("Tab", true)]).count, 1)
        target.select(1, from: 0, in: screens, sender: sender, release: { true }, select: { true })
        target.receive(0, in: screens, from: 0, in: screens, sender: sender)
        XCTAssertNil(target.current)
        let remaining = [screens[0]]
        target.receive(0, in: remaining, from: 0, in: screens, sender: sender)
        let fresh = target.current
        XCTAssertNotNil(fresh)
        XCTAssertNotEqual(old, fresh)
        XCTAssertTrue(target.filter([Input.key("Tab", false)]).isEmpty)
        var invalid = screens
        invalid[1].width = 0
        for list in [remaining, screens + screens, invalid] {
            target.select(1, from: 0, in: list, sender: sender,
                          release: { XCTFail(); return true }, select: { XCTFail(); return true })
        }
        XCTAssertEqual(target.current, fresh)
        XCTAssertEqual(target.filter([Input.text("new")]).count, 1)
    }
    func testMissingCurrentAndViewOnlyRetireHeldAndQueuedInput() {
        let target = ShortcutTarget()
        let queue = DispatchQueue(label: "test.permission")
        var sent: [JSON] = []
        let sender = InputSender(queue: queue, append: Input.append) { sent.append(contentsOf: $0) }
        let chord = [Input.key("Tab", true), Input.key("Tab", false)]
        target.reset(sender, index: ShortcutTarget.displayIndex([:]), displays: screens)
        XCTAssertNil(target.current)
        target.reset(sender, index: ShortcutTarget.displayIndex(["current": 0]), displays: screens)
        for missing in [[DisplayInfo](), Array(screens.dropFirst()), screens + screens] {
            let old = target.current
            target.receive(0, in: missing, from: 0, in: screens, sender: sender)
            target.cancel(sender)
            XCTAssertNil(target.current)
            XCTAssertFalse(target.allowsShortcut(chord))
            XCTAssertTrue(target.filter(chord + [Input.move(0, 0), Input.button("left", true)]).isEmpty)
            target.receive(0, in: screens, from: 0, in: missing, sender: sender)
            XCTAssertNotEqual(target.current, old)
            XCTAssertEqual(target.filter(chord + [Input.move(0, 0)]).count, 3)
            XCTAssertTrue(target.allowsShortcut(chord))
        }
        queue.suspend()
        sender.send(target.filter([chord[0], Input.touch(2, "down", 0, 0)]))
        XCTAssertFalse(target.allowsShortcut(chord))
        let old = sender.currentTarget
        target.retireInput(sender)
        XCTAssertTrue(target.filter([chord[1], Input.touch(2, "move", 0, 0)]).isEmpty)
        XCTAssertTrue(target.allowsShortcut(chord))
        sender.shortcut(chord, for: old)
        sender.shortcut(chord, for: sender.currentTarget)
        queue.resume()
        queue.sync {}
        XCTAssertEqual(sent.map { $0.str("code") ?? "" }, ["Tab", "Tab"])
    }
    func testFailedCleanupKeepsOriginalReleases() {
        let target = ShortcutTarget()
        let sender = InputSender(append: Input.append) { _ in }
        target.reset(sender, index: 0, displays: screens)
        XCTAssertEqual(target.filter([Input.button("left", true)]).count, 1)
        target.select(1, from: 0, in: screens, sender: sender, release: { false }, select: { XCTFail(); return false })
        XCTAssertNotNil(target.current)
        XCTAssertEqual(target.filter([Input.button("left", false)]).count, 1)
    }
}
