import XCTest
@testable import Rete

final class KeyboardCompositionTests: XCTestCase {
    func testHangulJamoUpdatesStayMarkedUntilUnmark() {
        // UIKit can report standalone or conjoining Jamo before a composed syllable.
        for marked in ["ㄱ", "\u{1100}\u{1161}", "가", "각", "가"] {
            XCTAssertEqual(KeyboardComposition(text: marked, markedText: marked), .marked(marked))
        }
        XCTAssertEqual(KeyboardComposition(text: "가", markedText: nil), .committed("가"))
    }

    func testEmptyMarkStillBelongsToIME() {
        XCTAssertEqual(KeyboardComposition(text: "", markedText: ""), .marked(""))
        XCTAssertEqual(KeyboardComposition(text: "", markedText: nil), .empty)
    }

    func testRepeatedFinalizationAfterDrainingFieldAndSameTextInNewInput() {
        // KeyField clears text before delivery. Subsequent unmark/editingChanged
        // sees an empty field, while a new identical input is a separate commit.
        XCTAssertEqual(KeyboardComposition(text: "한", markedText: nil), .committed("한"))
        for _ in 0..<2 {
            XCTAssertEqual(KeyboardComposition(text: "", markedText: nil), .empty)
        }
        XCTAssertEqual(KeyboardComposition(text: "한", markedText: nil), .committed("한"))
    }
}
