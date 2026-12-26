import XCTest
@testable import Airhand

/// 检查更新选版本的规则（和桌面版 client/src-tauri/src/update/mod.rs、Android 的 UpdateCheckTest 是同一套）
final class UpdateTests: XCTestCase {
    private let repo = "sqlpxc/airhand"

    private func v(_ s: String) -> AppVersion { AppVersion(s)! }

    private func release(_ tag: String, prerelease: Bool, ipa: Bool = true, draft: Bool = false) -> JSON {
        let ver = tag.hasPrefix("v") ? String(tag.dropFirst()) : tag
        var assets: [JSON] = [["name": "SHA256SUMS.txt", "browser_download_url": "https://github.com/\(repo)/releases/download/\(tag)/SHA256SUMS.txt"]]
        if ipa {
            assets.append([
                "name": "Rete_\(ver)_full_ios-unsigned.ipa",
                "browser_download_url": "https://github.com/\(repo)/releases/download/\(tag)/Rete_\(ver)_full_ios-unsigned.ipa",
            ])
        }
        return ["tag_name": tag, "draft": draft, "prerelease": prerelease,
                "html_url": "https://github.com/\(repo)/releases/tag/\(tag)", "assets": assets]
    }

    private var list: [JSON] {
        [release("v0.4.1-rc.4", prerelease: true), release("v0.4.1-rc.10", prerelease: true), release("v0.4.0", prerelease: false),
         release("v0.4.0-rc.5", prerelease: true), release("v0.3.1", prerelease: false)]
    }

    private func picked(_ l: [JSON], _ c: UpdateChannel, _ current: String) -> String? {
        UpdateCheck.pick(l, channel: c, current: v(current), repo: repo)?.version
    }

    func testVersions() {
        XCTAssertGreaterThan(v("0.4.1"), v("0.4.1-rc.10"))
        XCTAssertGreaterThan(v("0.4.1-rc.10"), v("0.4.1-rc.9"))
        XCTAssertGreaterThan(v("0.4.1-rc.1"), v("0.4.0"))
        XCTAssertGreaterThan(v("0.10.0"), v("0.9.9"))
        XCTAssertLessThan(v("1.0.0-alpha"), v("1.0.0-alpha.1"))
        XCTAssertLessThan(v("1.0.0-alpha.1"), v("1.0.0-beta"))
        XCTAssertLessThan(v("1.0.0-2"), v("1.0.0-rc"))
        XCTAssertEqual(v("v0.4.0"), v("0.4.0"))
        XCTAssertEqual(v("0.4.1-rc.4").description, "0.4.1-rc.4")
        XCTAssertTrue(v("0.4.1-rc.4").prerelease)
        XCTAssertNil(AppVersion("nightly"))
        XCTAssertNil(AppVersion("0.4"))
    }

    func testStableChannelOnlyTakesReleases() {
        XCTAssertEqual(picked(list, .stable, "0.3.1"), "0.4.0")
        XCTAssertNil(picked(list, .stable, "0.4.0"))
        // 装着预发布版、换回了正式版：不降级
        XCTAssertNil(picked(list, .stable, "0.4.1-rc.4"))
    }

    func testPrereleaseChannelTakesTheNewest() {
        XCTAssertEqual(picked(list, .prerelease, "0.4.0"), "0.4.1-rc.10")
        XCTAssertNil(picked(list, .prerelease, "0.4.1-rc.10"))
        XCTAssertEqual(picked(list + [release("v0.4.1", prerelease: false)], .prerelease, "0.4.1-rc.10"), "0.4.1")
    }

    func testSkipsDraftsOddTagsAndReleasesWithoutTheIpa() {
        let l = [
            release("v0.5.0", prerelease: false, draft: true),
            // 版本号带 -rc 却没标成 Pre-release 的也算预发布
            release("v0.4.2-rc.1", prerelease: false),
            release("nightly", prerelease: false),
            release("v0.4.3", prerelease: false, ipa: false),
            release("v0.4.1", prerelease: false),
        ]
        XCTAssertEqual(picked(l, .stable, "0.4.0"), "0.4.1")
    }

    func testIpaMustComeFromTheRepo() {
        var r = release("v0.4.1", prerelease: false)
        var assets = r["assets"] as! [JSON]
        assets[1]["browser_download_url"] = "https://example.com/Rete.ipa"
        r["assets"] = assets
        XCTAssertNil(picked([r], .stable, "0.4.0"))
    }

    func testPickedReleaseDetails() {
        let r = UpdateCheck.pick([release("v0.4.1-rc.2", prerelease: true)], channel: .prerelease, current: v("0.4.0"), repo: repo)!
        XCTAssertTrue(r.prerelease)
        XCTAssertEqual(r.page, "https://github.com/\(repo)/releases/tag/v0.4.1-rc.2")
    }

    func testRepoNames() {
        XCTAssertTrue(UpdateCheck.validRepo("sqlpxc/airhand"))
        for bad in ["", "airhand", "/airhand", "sqlpxc/", "a/b/c", "a b/c"] { XCTAssertFalse(UpdateCheck.validRepo(bad), bad) }
    }

    private let brandTemplate = "Acme_Remote_{version}_{profile}_{brand}_{target}"
    private let brandKeyId = "1234567890abcdef1234567890abcdef"

    private func brandedIdentity() -> UpdateIdentity {
        UpdateIdentity(template: brandTemplate, brand: "acme", profile: "full",
                       channel: "stable-acme-full", signingKeyId: brandKeyId)
    }

    private func releaseWithAssets(_ tag: String, _ names: [String]) -> JSON {
        ["tag_name": tag, "draft": false, "prerelease": false,
         "html_url": "https://github.com/\(repo)/releases/tag/\(tag)",
         "assets": names.map {
             ["name": $0, "browser_download_url": "https://github.com/\(repo)/releases/download/\(tag)/\($0)"]
         }]
    }

    func testInfoPlistIdentityDerivesProfileAndBaseDefaults() {
        let base = UpdateIdentity.fromInfoPlist { _ in "" }
        XCTAssertTrue(base.isValid)
        XCTAssertEqual(base.template, "Rete_{version}_{profile}_{target}")
        XCTAssertEqual(base.baseProfile, "full")
        XCTAssertEqual(base.assetName(version: "1.2.3"), "Rete_1.2.3_full_ios-unsigned.ipa")
        XCTAssertEqual(base.assetNames(version: "1.2.3"),
                       ["Rete_1.2.3_full_ios-unsigned.ipa", "Rete_1.2.3_ios-unsigned.ipa",
                        "Airhand_1.2.3_full_ios-unsigned.ipa", "Airhand_1.2.3_ios-unsigned.ipa"])

        let info = [
            "AirhandBrandId": "acme",
            "AirhandUpdateChannel": "stable-acme-full",
            "AirhandUpdateAssetName": brandTemplate,
            "AirhandUpdateSigningKeyId": brandKeyId,
        ]
        let identity = UpdateIdentity.fromInfoPlist { info[$0] ?? "" }
        XCTAssertTrue(identity.isValid)
        XCTAssertEqual(identity.profile, "full")
        XCTAssertEqual(identity.assetName(version: "1.2.3"), "Acme_Remote_1.2.3_full_acme_ios-unsigned.ipa")
        XCTAssertEqual(identity.assetName(version: "1.2.3-rc.4"), "Acme_Remote_1.2.3-rc.4_full_acme_ios-unsigned.ipa")

        // Unsubstituted Xcode build settings fall back to the base defaults.
        let unsubstituted = UpdateIdentity.fromInfoPlist { _ in "$(RETE_UPDATE_ASSET_NAME)" }
        XCTAssertTrue(unsubstituted.isValid)
        XCTAssertEqual(unsubstituted.assetName(version: "1.2.3"), "Rete_1.2.3_full_ios-unsigned.ipa")

        let controller = UpdateIdentity.fromInfoPlist { key in
            key == "AirhandUpdateProfile" ? "controller" : ""
        }
        XCTAssertTrue(controller.isValid)
        XCTAssertEqual(controller.baseProfile, "controller")
        XCTAssertEqual(controller.assetName(version: "1.2.3"), "Rete_1.2.3_controller_ios-unsigned.ipa")
        XCTAssertEqual(controller.assetNames(version: "1.2.3"), ["Rete_1.2.3_controller_ios-unsigned.ipa"])

        // Mobile base profile allowlist fails closed for unknown values.
        for bad in ["relay", "web-console", "bogus", "Controller"] {
            let identity = UpdateIdentity.fromInfoPlist { key in
                key == "AirhandUpdateProfile" ? bad : ""
            }
            XCTAssertFalse(identity.isValid, bad)
            XCTAssertNil(identity.assetName(version: "1.2.3"), bad)
            XCTAssertEqual(identity.assetNames(version: "1.2.3"), [], bad)
        }
        let blankProfile = UpdateIdentity.fromInfoPlist { key in
            key == "AirhandUpdateProfile" ? "   " : ""
        }
        XCTAssertTrue(blankProfile.isValid)
        XCTAssertEqual(blankProfile.baseProfile, "full")
        XCTAssertEqual(blankProfile.assetName(version: "1.2.3"), "Rete_1.2.3_full_ios-unsigned.ipa")
    }

    func testAssetTemplateValidationAndChannelBinding() {
        for bad in ["", "Rete_{version}.ipa", "Rete_{version}_{target}_{brand}",
                    "Rete_{brand}.{version}_{target}", "Rete_{version}_{version}_{target}",
                    "Rete_{version}_{target}_{unknown}", "Rete/{version}_{target}",
                    "Rete_{version}_{target!", "Rete_{version}-{profile}_{target}",
                    "Rete_{version}_{profile}_{profile}_{target}",
                    "Rete_{version}_{profile}"] {
            let identity = UpdateIdentity(template: bad)
            XCTAssertFalse(identity.isValid, bad)
            XCTAssertNil(identity.assetName(version: "1.2.3"), bad)
        }
        XCTAssertFalse(UpdateIdentity(template: "Rete_{version}_{target}", brand: "acme", profile: "full",
                                      channel: "stable-acme-full", signingKeyId: brandKeyId).isValid)
        XCTAssertFalse(UpdateIdentity(template: brandTemplate, brand: "acme", profile: "controller",
                                      channel: "stable-acme-full", signingKeyId: brandKeyId).isValid)
        XCTAssertFalse(UpdateIdentity(template: brandTemplate, brand: "acme", profile: "full",
                                      channel: "stable-beta-full", signingKeyId: brandKeyId).isValid)
        XCTAssertFalse(UpdateIdentity(template: brandTemplate, brand: "acme", profile: "full",
                                      channel: "stable-acme-full", signingKeyId: "").isValid)
        XCTAssertFalse(UpdateIdentity(template: brandTemplate, brand: "acme", profile: "full",
                                      channel: "stable-acme-full", signingKeyId: String(repeating: "0", count: 32)).isValid)
        XCTAssertNil(UpdateIdentity.profileFromChannel("stable-acme-full", brand: ""))
        XCTAssertNil(UpdateIdentity.profileFromChannel("stable-acme", brand: "acme"))
    }

    func testBaseProfileSelectionPrefersCanonicalNameAndRejectsOtherProfiles() {
        let full = UpdateIdentity()
        let controller = UpdateIdentity(template: "Rete_{version}_{profile}_{target}", baseProfile: "controller")
        let agent = UpdateIdentity(template: "Rete_{version}_{profile}_{target}", baseProfile: "agent")
        let fullName = "Rete_1.2.3_full_ios-unsigned.ipa"
        let legacyReteName = "Rete_1.2.3_ios-unsigned.ipa"
        let legacyName = "Airhand_1.2.3_ios-unsigned.ipa"
        let legacyFullName = "Airhand_1.2.3_full_ios-unsigned.ipa"
        let controllerName = "Rete_1.2.3_controller_ios-unsigned.ipa"
        let agentName = "Rete_1.2.3_agent_ios-unsigned.ipa"

        XCTAssertEqual(Set([fullName, legacyReteName, legacyName, legacyFullName, controllerName, agentName]).count, 6)

        let pickedFull = UpdateCheck.pick([releaseWithAssets("v1.2.3", [legacyName, legacyFullName, controllerName, fullName])],
                                          channel: .stable, current: v("1.2.2"), repo: repo, identity: full)
        XCTAssertEqual(pickedFull?.assetName, fullName)
        let pickedLegacy = UpdateCheck.pick([releaseWithAssets("v1.2.3", [legacyName])],
                                            channel: .stable, current: v("1.2.2"), repo: repo, identity: full)
        XCTAssertEqual(pickedLegacy?.assetName, legacyName)
        let pickedLegacyFull = UpdateCheck.pick([releaseWithAssets("v1.2.3", [legacyFullName])],
                                                channel: .stable, current: v("1.2.2"), repo: repo, identity: full)
        XCTAssertEqual(pickedLegacyFull?.assetName, legacyFullName)
        let pickedLegacyRete = UpdateCheck.pick([releaseWithAssets("v1.2.3", [legacyReteName])],
                                                channel: .stable, current: v("1.2.2"), repo: repo, identity: full)
        XCTAssertEqual(pickedLegacyRete?.assetName, legacyReteName)
        XCTAssertNil(UpdateCheck.pick([releaseWithAssets("v1.2.3", [controllerName, agentName])],
                                      channel: .stable, current: v("1.2.2"), repo: repo, identity: full))

        let pickedController = UpdateCheck.pick(
            [releaseWithAssets("v1.2.3", [legacyName, fullName, controllerName])],
            channel: .stable, current: v("1.2.2"), repo: repo, identity: controller)
        XCTAssertEqual(pickedController?.assetName, controllerName)
        XCTAssertNil(UpdateCheck.pick([releaseWithAssets("v1.2.3", [legacyName, fullName])],
                                      channel: .stable, current: v("1.2.2"), repo: repo, identity: controller))
        let pickedAgent = UpdateCheck.pick([releaseWithAssets("v1.2.3", [fullName, agentName])],
                                           channel: .stable, current: v("1.2.2"), repo: repo, identity: agent)
        XCTAssertEqual(pickedAgent?.assetName, agentName)
    }

    func testBrandedPickSelectsRenderedAssetOnly() {
        let identity = brandedIdentity()
        let expected = "Acme_Remote_1.2.3_full_acme_ios-unsigned.ipa"
        let other = "Acme_Remote_1.2.3_controller_acme_ios-unsigned.ipa"
        let base = "Airhand_1.2.3_ios-unsigned.ipa"
        let picked = UpdateCheck.pick([releaseWithAssets("v1.2.3", [base, other, expected])],
                                      channel: .stable, current: v("1.2.2"), repo: repo, identity: identity)!
        XCTAssertEqual(picked.assetName, expected)
        XCTAssertEqual(picked.page, "https://github.com/\(repo)/releases/tag/v1.2.3")
        XCTAssertNil(UpdateCheck.pick([releaseWithAssets("v1.2.3", [base, other])],
                                      channel: .stable, current: v("1.2.2"), repo: repo, identity: identity))
        let basePicked = UpdateCheck.pick([releaseWithAssets("v1.2.3", [base, expected])],
                                          channel: .stable, current: v("1.2.2"), repo: repo)!
        XCTAssertEqual(basePicked.assetName, base)
        let invalid = UpdateIdentity(template: "wrong_{version}_{target}")
        XCTAssertNil(UpdateCheck.pick([releaseWithAssets("v1.2.3", [base, expected])],
                                      channel: .stable, current: v("1.2.2"), repo: repo, identity: invalid))
    }

    func testManifestFormatAcceptsReteAndLegacyAirhand() {
        XCTAssertTrue(UpdateManifestFormat.accepts("rete-update-v1"))
        XCTAssertTrue(UpdateManifestFormat.accepts("airhand-update-v1"))
        XCTAssertFalse(UpdateManifestFormat.accepts("other-update-v1"))
        XCTAssertEqual(UpdateManifestFormat.primary, "rete-update-v1")
        XCTAssertEqual(UpdateManifestFormat.legacy, "airhand-update-v1")
    }

    /// 更新的设置：默认正式版、自动检查；旧的设置文件里没有也读得出；认不出来的通道当作正式版
    func testSettings() throws {
        let def = try JSONDecoder().decode(AppSettings.self, from: Data("{}".utf8))
        XCTAssertEqual(def.updateChannel, "stable")
        XCTAssertTrue(def.checkUpdates)
        var s = AppSettings()
        s.updateChannel = "prerelease"
        s.checkUpdates = false
        let back = try JSONDecoder().decode(AppSettings.self, from: JSONEncoder().encode(s))
        XCTAssertEqual(back.updateChannel, "prerelease")
        XCTAssertFalse(back.checkUpdates)
        let odd = try JSONDecoder().decode(AppSettings.self, from: Data(#"{"updateChannel":"beta"}"#.utf8))
        XCTAssertEqual(odd.updateChannel, "stable")
    }
}
