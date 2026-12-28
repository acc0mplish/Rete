import Foundation
import XCTest
@testable import Rete

final class KoreanTests: XCTestCase {
    func testFirstLanguageSelectsKorean() throws {
        let korean = try XCTUnwrap(L.koTable["cancel"])
        let english = try XCTUnwrap(L.enTable["cancel"])
        XCTAssertNotEqual(korean, english)

        for tag in ["ko", "ko-KR", "ko_KR", "KO-kr"] {
            XCTAssertEqual(L.localized("cancel", preferredLanguages: [tag, "en"]), korean, tag)
        }

        for languages in [["en"], [], ["en-US", "ko-KR"], ["ja", "ko"], ["kok", "ko"]] {
            XCTAssertEqual(L.localized("cancel", preferredLanguages: languages), english, "\(languages)")
        }
    }

    func testMissingTranslationsFallBackToEnglishOrOriginalKey() throws {
        let english = try XCTUnwrap(L.enTable["settings_server"])
        XCTAssertNil(L.koTable["settings_server"])
        XCTAssertEqual(L.localized("settings_server", preferredLanguages: ["ko-KR"]), english)

        let unknown = "__korean_tests_unknown_key__"
        for languages in [["ko-KR"], ["en"], []] {
            XCTAssertEqual(L.localized(unknown, preferredLanguages: languages), unknown, "\(languages)")
        }
    }

    func testCoreMobileMessagesContainHangul() {
        let coreKeys = [
            "cancel", "tab_connect", "tab_share", "connect_title", "control", "view_only",
            "view_only_hint", "pairing_title", "pairing_hint", "session_safety",
            "safety_intro", "safety_check", "safety_mismatch", "notice_android_no_input",
        ]
        let mobileKeys = L.enTable.keys.filter { $0.hasPrefix("share_") || $0.hasPrefix("problem_") }

        for key in (coreKeys + mobileKeys).sorted() {
            let translation = L.localized(key, preferredLanguages: ["ko-KR"])
            XCTAssertNotEqual(translation, L.enTable[key], key)
            XCTAssertNotNil(translation.range(of: "[가-힣]", options: .regularExpression), key)
        }
    }

    func testKoreanFormatsPreserveEnglishPlaceholdersInOrder() throws {
        let placeholder = try NSRegularExpression(pattern: "%%|%(?:[0-9]+\\$)?(?:ll|l)?[@diu]|%")

        func placeholders(in value: String) -> [String] {
            let range = NSRange(value.startIndex..<value.endIndex, in: value)
            return placeholder.matches(in: value, range: range).compactMap { match in
                Range(match.range, in: value).map { String(value[$0]) }
            }
        }

        for key in L.koTable.keys.sorted() {
            let english = try XCTUnwrap(L.enTable[key], key)
            let korean = L.localized(key, preferredLanguages: ["ko-KR"])
            XCTAssertEqual(placeholders(in: korean), placeholders(in: english), key)
        }
    }
}
