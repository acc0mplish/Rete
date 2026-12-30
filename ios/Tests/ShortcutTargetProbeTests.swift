import Foundation
import XCTest
@testable import Rete

final class ShortcutTargetProbeTests: XCTestCase {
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
