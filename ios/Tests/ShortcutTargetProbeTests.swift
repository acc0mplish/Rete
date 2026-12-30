import Foundation
import XCTest
@testable import Rete

final class ShortcutTargetProbeTests: XCTestCase {
    func testEffectiveGestureModeChangeRetiresQueuedShortcutsAndTickets() throws {
        let input = ShortcutDeliveryFixture()
        let gestures = Gestures()
        let original = try XCTUnwrap(input.readiness.ticket)
        let revision = try XCTUnwrap(input.target.current)
        let releaseBatch = "0: ControlLeft down, ControlLeft up"

        func transition(_ preference: String, from previous: Gestures.Mode) {
            XCTAssertTrue(ShortcutTarget.applyGestureMode(
                preference, phone: false, multitouch: false, gestures: gestures
            ) {
                XCTAssertEqual(gestures.mode, previous)
                input.cancel()
                XCTAssertNil(input.readiness.ticket)
                input.send([Input.key("ControlLeft", false)])
            })
        }

        input.withPausedDelivery {
            input.send([Input.key("ControlLeft", true)], now: false)
            input.tap(original, key: "KeyA")
            transition("touch", from: .trackpad)
            input.refresh()
            input.tap(original, key: "KeyA")
            input.sender.shortcut([Input.key("KeyB", true)], for: revision)
        }
        input.drain(in: self)
        XCTAssertEqual(gestures.mode, .touch)
        XCTAssertEqual(input.batches, ["0: ControlLeft down", "0: ControlLeft up"])
        let touch = try XCTUnwrap(input.readiness.ticket)
        XCTAssertNotEqual(touch, original)

        input.withPausedDelivery {
            input.send([Input.key("ControlLeft", true), Input.key("ControlLeft", false)], now: false)
            input.tap(touch, key: "KeyA")
            input.keyboardOpen = false
            transition("auto", from: .touch)
            input.refresh()
            XCTAssertNil(input.readiness.ticket)
            input.tap(touch, key: "KeyA")
        }
        input.drain(in: self)
        XCTAssertEqual(gestures.mode, .trackpad)
        let cleanup = ["0: ControlLeft down", "0: ControlLeft up", releaseBatch]
        XCTAssertEqual(input.batches, cleanup)

        input.keyboardOpen = true
        input.refresh()
        let trackpad = try XCTUnwrap(input.readiness.ticket)
        let trackpadRevision = input.target.current
        input.withPausedDelivery {
            input.tap(touch, key: "KeyA")
            input.tap(trackpad)
            XCTAssertFalse(ShortcutTarget.applyGestureMode(
                "trackpad", phone: false, multitouch: false, gestures: gestures
            ) { XCTFail("Equivalent preference retired active input") })
            input.refresh()
        }
        input.drain(in: self)
        XCTAssertEqual(input.target.current, trackpadRevision)
        XCTAssertEqual(input.readiness.ticket, trackpad)
        XCTAssertEqual(input.batches, cleanup + [ShortcutDeliveryFixture.chord(on: 0)])
    }

    func testOnlyCurrentShortcutReachesConfirmedDisplay() throws {
        let input = ShortcutDeliveryFixture()
        var displays = input.displays
        guard displays[0].index == 0, displays[1].index == 1,
              displays[0].name == displays[1].name else {
            XCTFail("Expected two displays with distinct IDs and the same name")
            return
        }
        let original = try XCTUnwrap(input.readiness.ticket)

        func rejectsStaleCallbacks(_ work: () -> Void, at stage: String) -> Bool {
            input.withPausedDelivery(work)
            input.drain(in: self)
            let batches = input.batches
            XCTAssertTrue(batches.isEmpty, "\(stage) emitted stale input: \(batches)")
            return batches.isEmpty
        }

        guard rejectsStaleCallbacks({
            input.tap(original, key: "KeyA")
            input.receive(display: 1, displays: displays)
            input.tap(original, key: "KeyA")
            input.refresh()
            input.tap(original, key: "KeyA")
        }, at: "Same-name display switch") else { return }
        let switched = try XCTUnwrap(input.readiness.ticket)

        let width = displays[1].width
        displays[1].width = displays[1].height
        displays[1].height = width
        guard rejectsStaleCallbacks({
            input.tap(switched, key: "KeyA")
            input.receive(display: 1, displays: displays)
            input.tap(switched, key: "KeyA")
            input.refresh()
            input.tap(switched, key: "KeyA")
        }, at: "Rotation") else { return }
        let rotated = try XCTUnwrap(input.readiness.ticket)

        displays[1].width *= 2
        displays[1].height *= 2
        guard rejectsStaleCallbacks({
            input.tap(rotated, key: "KeyA")
            input.receive(display: 1, displays: displays)
            input.tap(rotated, key: "KeyA")
            input.refresh()
            input.tap(rotated, key: "KeyA")
        }, at: "Scale") else { return }
        let scaled = try XCTUnwrap(input.readiness.ticket)

        guard rejectsStaleCallbacks({
            input.keyboardOpen = false
            input.tap(scaled, key: "KeyA")
        }, at: "Hidden panel") else { return }

        guard rejectsStaleCallbacks({
            input.cancel()
            input.keyboardOpen = true
            input.refresh()
            for stale in [original, switched, rotated, scaled] {
                input.tap(stale, key: "KeyA")
            }
        }, at: "Reopened panel") else { return }

        let current = try XCTUnwrap(input.readiness.ticket)
        input.tap(current, key: "KeyA")
        input.drain(in: self)
        let batches = input.batches
        guard batches.count == 1, let batch = batches.first else {
            XCTFail("Expected one delivery, got \(batches)")
            return
        }

        let fields = batch.components(separatedBy: ": ")
        guard fields.count == 2, fields[0] == "1" else {
            XCTFail("Expected a delivery to display 1, got \(batch)")
            return
        }
        let transitions = fields[1].components(separatedBy: ", ")
        guard transitions == ["AltLeft down", "KeyA down", "KeyA up", "AltLeft up"] else {
            XCTFail("Unexpected key transitions: \(transitions)")
            return
        }
        let tokens = transitions.map { transition in
            let parts = transition.split(separator: " ")
            return String(parts[0]) + (parts[1] == "down" ? "+" : "-")
        }
        print((["RETE_MOBILE_SHORTCUT_V1", "ios", fields[0]] + tokens).joined(separator: " "))
    }
}
