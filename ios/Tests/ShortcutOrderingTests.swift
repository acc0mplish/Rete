import Foundation
import XCTest
@testable import Rete

final class ShortcutOrderingTests: XCTestCase {
    func testHostNoticesFenceShortcutsWhileMainDeliveryIsPaused() {
        let input = DispatchQueue(label: "test.input.notices")
        let ui = DispatchQueue(label: "test.paused.main")
        var commands: [[String]] = []
        let sender = ShortcutOrdering<String>(queue: input, append: { $0.append($1) }) {
            commands.append($0)
        }
        ui.suspend()
        input.suspend()
        let old = sender.currentTarget
        sender.shortcut(["old"], for: old)
        let displays = sender.beginTargetNotice()
        ui.async(execute: DispatchWorkItem {
            XCTAssertNil(sender.finishTargetNotice(displays))
            sender.shortcut(["between notices"], for: sender.currentTarget)
        })
        let viewOnly = sender.beginTargetNotice()
        let paused = sender.currentTarget
        ui.async(execute: DispatchWorkItem {
            XCTAssertNotNil(sender.finishTargetNotice(viewOnly))
        })
        sender.shortcut(["paused"], for: paused)
        input.resume()
        input.sync {}
        XCTAssertTrue(commands.isEmpty)
        ui.resume()
        ui.sync {}
        sender.shortcut(["stale"], for: paused)
        sender.shortcut(["fresh"], for: sender.currentTarget)
        input.sync {}
        XCTAssertEqual(commands, [["fresh"]])

        let pending = sender.beginTargetNotice()
        _ = sender.permissionNotice(missing: true, cleanup: ["release"])
        _ = sender.finishTargetNotice(pending)
        sender.shortcut(["denied"], for: sender.currentTarget)
        let previous = sender.beginTargetNotice()
        let connection = sender.beginConnection()
        XCTAssertNil(sender.finishTargetNotice(previous))
        sender.shortcut(["before hello"], for: sender.currentTarget)
        sender.restorePermission(connection)
        input.sync {}
        XCTAssertEqual(commands, [["fresh"], ["release"]])
    }

    func testReconnectRequiresFreshHelloAndDoesNotOverrideNewDenial() {
        let queue = DispatchQueue(label: "test.input.reconnect")
        var commands: [[String]] = []
        let sender = ShortcutOrdering<String>(queue: queue, append: { $0.append($1) }) {
            commands.append($0)
        }
        queue.suspend()
        let old = sender.currentTarget
        sender.send(["pending"])
        sender.shortcut(["old"], for: old)
        let denied = sender.permissionNotice(missing: true, cleanup: ["release"])
        let connection = sender.beginConnection()
        sender.restorePermission(denied)
        sender.send(["before hello"])
        sender.restorePermission(connection)
        sender.shortcut(["late"], for: old)
        sender.send(["fresh"])
        queue.resume()
        queue.sync {}
        XCTAssertEqual(commands, [["release"], ["fresh"]])

        let next = sender.beginConnection()
        _ = sender.permissionNotice(missing: true, cleanup: ["release"])
        sender.restorePermission(next)
        sender.send(["blocked"])
        queue.sync {}
        XCTAssertEqual(commands, [["release"], ["fresh"]])
    }

    func testQueuedHardwareCtrlUpPrecedesImmediateTabAndLaterInput() {
        let queue = DispatchQueue(label: "test.input.order")
        var commands: [[String]] = []
        let sender = ShortcutOrdering<String>(queue: queue, append: { $0.append($1) }) {
            commands.append($0)
        }
        queue.suspend()
        sender.send(["ControlLeft up"])
        sender.shortcut(["Tab down", "Tab up"], for: sender.currentTarget)
        sender.send(["KeyA down"])
        queue.resume()
        queue.sync {}
        XCTAssertEqual(commands, [["ControlLeft up"], ["Tab down", "Tab up"], ["KeyA down"]])
    }

    func testChangedTargetCancelsOnlyShortcutAndRejectsStaleTap() {
        let queue = DispatchQueue(label: "test.input.cancel")
        var commands: [[String]] = []
        let sender = ShortcutOrdering<String>(queue: queue, append: { $0.append($1) }) {
            commands.append($0)
        }
        let old = sender.currentTarget
        queue.suspend()
        sender.send(["ControlLeft up"], now: false)
        sender.shortcut(["stale down", "stale up"], for: old)
        sender.cancelShortcuts()
        sender.shortcut(["late"], for: old)
        let current = sender.currentTarget
        let chord = ["AltLeft down", "Tab down", "Tab up", "AltLeft up"]
        sender.shortcut(chord, for: current)
        queue.resume()
        queue.sync {}
        XCTAssertNotEqual(old, current)
        XCTAssertEqual(commands, [["ControlLeft up"], chord])
    }

    func testTeardownDuringPrecedingReleaseRetiresOnlyOldTarget() {
        let queue = DispatchQueue(label: "test.input.teardown")
        var commands: [[String]] = []
        var sender: ShortcutOrdering<String>!
        sender = ShortcutOrdering(queue: queue, append: { $0.append($1) }) { events in
            commands.append(events)
            if events == ["ControlLeft up"] { sender.cancelShortcuts() }
        }
        defer { sender = nil }
        queue.suspend()
        let original = sender.currentTarget
        sender.send(["ControlLeft up"])
        sender.shortcut(["obsolete"], for: original)
        queue.resume()
        queue.sync {}
        sender.shortcut(["late"], for: original)
        sender.shortcut(["fresh"], for: sender.currentTarget)
        queue.sync {}
        XCTAssertEqual(commands, [["ControlLeft up"], ["fresh"]])
    }

    func testClearRetiresPendingAndDetachedBatches() {
        let queue = DispatchQueue(label: "test.input.clear")
        var commands: [[String]] = []
        let sender = ShortcutOrdering<String>(queue: queue, append: { $0.append($1) }) {
            commands.append($0)
        }
        queue.suspend()
        sender.send(["old"])
        sender.shortcut(["old shortcut"], for: sender.currentTarget)
        sender.send(["pending"])
        sender.clear()
        sender.send(["new"])
        queue.resume()
        queue.sync {}
        XCTAssertEqual(commands, [["new"]])
    }
}
