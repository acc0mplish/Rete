import XCTest
@testable import Rete

final class ShortcutRotationTests: XCTestCase {
    func testSameNameRotationDeliversDelayedPhysicalReleaseBeforeCurrentPageChord() {
        let input = ShortcutDeliveryFixture()
        input.send([Input.key("ControlLeft", true)])
        input.drain(in: self)
        let portrait = input.readiness.ticket
        XCTAssertNotNil(portrait)
        var rotated = input.displays
        let width = rotated[0].width
        rotated[0].width = rotated[0].height
        rotated[0].height = width

        input.withPausedDelivery {
            input.send([Input.key("ControlLeft", false)], now: false)
            input.tap(portrait, key: "KeyP")
            input.receive(display: 0, displays: rotated)
            input.tap(portrait, key: "KeyR")
            input.refresh()
            input.tap(portrait, key: "KeyO")
            input.tap(input.readiness.ticket)
        }
        input.drain(in: self)
        let landscape = input.readiness.ticket
        XCTAssertNotNil(landscape)
        XCTAssertNotEqual(portrait, landscape)
        let afterRotation = [
            "0: ControlLeft down", "0: ControlLeft up", ShortcutDeliveryFixture.chord(on: 0)
        ]
        XCTAssertEqual(input.batches, afterRotation)

        input.withPausedDelivery {
            input.tap(landscape, key: "KeyL")
            input.cancel()
            input.page = 1
            input.refresh()
            input.tap(landscape, key: "KeyS")
            input.tap(input.readiness.ticket, key: "KeyW")
            input.tap(input.readiness.ticket, page: 1)
        }
        input.drain(in: self)
        XCTAssertEqual(input.batches, afterRotation + [ShortcutDeliveryFixture.chord(on: 0)])
    }
}
