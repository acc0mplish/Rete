package app.rete.android.core

import app.rete.android.data.Settings
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.math.BigInteger
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.util.Base64

/** 自动更新选版本的规则（和桌面版 client/src-tauri/src/update/mod.rs 的测试是同一套） */
class UpdateCheckTest {
    private val repo = "sqlpxc/rete"

    private fun v(s: String) = AppVersion.parse(s)!!

    private fun release(tag: String, prerelease: Boolean, withApk: Boolean = true, draft: Boolean = false): JSONObject {
        val ver = tag.removePrefix("v")
        val assets = JSONArray().put(
            JSONObject()
                .put("name", "SHA256SUMS.txt")
                .put("browser_download_url", "https://github.com/$repo/releases/download/$tag/SHA256SUMS.txt"),
        )
        if (withApk) {
            assets.put(
                JSONObject()
                    .put("name", "Rete_${ver}_full_android.apk")
                    .put("browser_download_url", "https://github.com/$repo/releases/download/$tag/Rete_${ver}_full_android.apk")
                    .put("size", 17_000_000)
                    .put("digest", "sha256:" + "AB".repeat(32)),
            )
        }
        return JSONObject()
            .put("tag_name", tag)
            .put("draft", draft)
            .put("prerelease", prerelease)
            .put("html_url", "https://github.com/$repo/releases/tag/$tag")
            .put("assets", assets)
    }

    private fun list() = JSONArray()
        .put(release("v0.4.1-rc.4", true))
        .put(release("v0.4.1-rc.10", true))
        .put(release("v0.4.0", false))
        .put(release("v0.4.0-rc.5", true))
        .put(release("v0.3.1", false))

    private fun picked(l: JSONArray, c: UpdateChannel, current: String) = UpdateCheck.pick(l, c, v(current), repo)?.version

    @Test
    fun versions() {
        assertTrue(v("0.4.1") > v("0.4.1-rc.10"))
        assertTrue(v("0.4.1-rc.10") > v("0.4.1-rc.9"))
        assertTrue(v("0.4.1-rc.1") > v("0.4.0"))
        assertTrue(v("0.10.0") > v("0.9.9"))
        assertTrue(v("1.0.0-alpha") < v("1.0.0-alpha.1"))
        assertTrue(v("1.0.0-alpha.1") < v("1.0.0-beta"))
        assertTrue(v("1.0.0-2") < v("1.0.0-rc"))
        assertEquals(0, v("v0.4.0").compareTo(v("0.4.0")))
        assertEquals("0.4.1-rc.4", v("0.4.1-rc.4").toString())
        assertTrue(v("0.4.1-rc.4").prerelease)
        assertFalse(v("0.4.1").prerelease)
        assertNull(AppVersion.parse("nightly"))
        assertNull(AppVersion.parse("0.4"))
    }

    @Test
    fun stableChannelOnlyTakesReleases() {
        assertEquals("0.4.0", picked(list(), UpdateChannel.STABLE, "0.3.1"))
        assertNull(picked(list(), UpdateChannel.STABLE, "0.4.0"))
        // 装着预发布版、换回了正式版：不降级
        assertNull(picked(list(), UpdateChannel.STABLE, "0.4.1-rc.4"))
    }

    @Test
    fun prereleaseChannelTakesTheNewest() {
        assertEquals("0.4.1-rc.10", picked(list(), UpdateChannel.PRERELEASE, "0.4.0"))
        assertNull(picked(list(), UpdateChannel.PRERELEASE, "0.4.1-rc.10"))
        assertEquals("0.4.1", picked(list().put(release("v0.4.1", false)), UpdateChannel.PRERELEASE, "0.4.1-rc.10"))
    }

    @Test
    fun skipsDraftsOddTagsAndReleasesWithoutTheApk() {
        val l = JSONArray()
            .put(release("v0.5.0", false, draft = true))
            // 版本号带 -rc 却没标成 Pre-release 的也算预发布
            .put(release("v0.4.2-rc.1", false))
            .put(release("nightly", false))
            .put(release("v0.4.3", false, withApk = false))
            .put(release("v0.4.1", false))
        assertEquals("0.4.1", picked(l, UpdateChannel.STABLE, "0.4.0"))
    }

    @Test
    fun apkMustComeFromTheRepo() {
        val r = release("v0.4.1", false)
        r.getJSONArray("assets").getJSONObject(1).put("browser_download_url", "https://example.com/Rete.apk")
        assertNull(picked(JSONArray().put(r), UpdateChannel.STABLE, "0.4.0"))
    }

    @Test
    fun pickedReleaseDetails() {
        val r = UpdateCheck.pick(JSONArray().put(release("v0.4.1", false)), UpdateChannel.STABLE, v("0.4.0"), repo)!!
        assertFalse(r.prerelease)
        assertEquals("https://github.com/$repo/releases/tag/v0.4.1", r.page)
        assertEquals("Rete_0.4.1_full_android.apk", r.assetName)
        assertEquals(17_000_000L, r.size)
        assertEquals("ab".repeat(32), r.sha256)
        assertTrue(r.sums!!.endsWith("/v0.4.1/SHA256SUMS.txt"))
    }

    @Test
    fun checksums() {
        assertEquals("ab".repeat(32), UpdateCheck.digest("sha256:" + "AB".repeat(32)))
        assertNull(UpdateCheck.digest("md5:abc"))
        assertNull(UpdateCheck.digest(null))
        val sums = "${"11".repeat(32)}  Rete_0.4.1_windows-x64-setup.exe\n${"CD".repeat(32)}  Rete_0.4.1_full_android.apk\n"
        assertEquals("cd".repeat(32), UpdateCheck.sumOf(sums, "Rete_0.4.1_full_android.apk"))
        assertNull(UpdateCheck.sumOf(sums, "Rete_0.4.1_ios-unsigned.ipa"))
    }

    @Test
    fun repoNames() {
        assertTrue(UpdateCheck.validRepo("sqlpxc/rete"))
        for (bad in listOf("", "rete", "/rete", "sqlpxc/", "a/b/c", "a b/c")) assertFalse(bad, UpdateCheck.validRepo(bad))
    }

    @Test
    fun proxyPrefixes() {
        assertEquals("", UpdateProxy.normalize(""))
        assertEquals(UpdateProxy.GH_PROXY, UpdateProxy.normalize(" https://gh-proxy.org/// "))
        assertEquals("https://mirror.example:8443/gh/", UpdateProxy.normalize("https://mirror.example:8443/gh"))
        for (bad in listOf(
            "http://mirror.org", "file:///tmp", "https:///github.com", "https://a@b.org",
            "https://a:b@b.org", "https://b.org?q", "https://a.org/#", "https://a.org/%2e",
            "https://b.org/../a", "https://b.org:0", "https://b.org:65536", "https://a.org\\b",
            "https://a.org/\nb", "https://a.org/" + "x".repeat(512),
        )) assertNull(bad, UpdateProxy.normalize(bad))
    }

    // Node 发布脚本签出的样例，与桌面端共用。key 只供测试，生产构建不会从响应里取公钥。
    private val fixture by lazy {
        JSONObject(File(System.getProperty("rete.repo"), ".github/scripts/test-update.json").readText())
    }

    /** Picks an asset name present in the shared fixture that the Rete full identity accepts. */
    private fun fixtureAssetName(): String {
        val assets = JSONObject(fixture.getString("payload")).getJSONObject("assets")
        return UpdateIdentity().assetNames("1.2.3").first { assets.has(it) }
    }

    private fun fixtureRelease(): JSONObject {
        val name = fixtureAssetName()
        return release("v1.2.3", false).also { r ->
            val a = r.getJSONArray("assets").getJSONObject(1)
            a.put("name", name)
            a.put("browser_download_url", "https://github.com/$repo/releases/download/v1.2.3/$name")
        }
    }

    @Test
    fun signedChecksUseProxyAndOnlyTrustSignedInstallerMetadata() {
        val proxy = UpdateProxy.GH_PROXY
        val key = fixture.getString("key")
        val expectedName = fixtureAssetName()
        for (channel in UpdateChannel.entries) {
            val calls = mutableListOf<String>()
            val r = UpdateCheck.check(repo, channel, v("1.2.2"), proxy, key) { url, api ->
                calls.add(url)
                val hint = fixtureRelease().put("html_url", "https://github.com/$repo/releases/tag/other")
                if (!api) fixture.toString()
                else if (channel == UpdateChannel.STABLE) hint.toString() else list().put(hint).toString()
            }!!
            val query = if (channel == UpdateChannel.STABLE) "/latest" else "?per_page=30"
            val base = "https://github.com/$repo/releases"
            assertEquals(listOf("${proxy}https://api.github.com/repos/$repo/releases$query", "$proxy$base/download/v1.2.3/Rete-update.json"), calls)
            assertEquals("$base/tag/v1.2.3", r.page)
            assertEquals("$proxy$base/download/v1.2.3/$expectedName", r.url)
            assertEquals(expectedName, r.assetName)
            assertEquals(3L, r.size)
            assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", r.sha256)
            assertNull(r.sums)
        }
    }

    @Test
    fun noUnsignedFallbackOrReplay() {
        val key = fixture.getString("key")
        val proxy = UpdateProxy.GH_PROXY
        val text = fixture.toString()
        val candidate = UpdateCheck.pick(JSONArray().put(fixtureRelease()), UpdateChannel.STABLE, v("1.2.2"), repo)!!
        fun reject(body: String = text, source: String = repo, r: UpdateRelease = candidate) {
            assertThrows(InvalidManifest::class.java) { UpdateManifest.verify(body, key, source, r, proxy) }
        }
        reject("{}")
        reject(text.replace("ba7816bf", "ff7816bf"))
        reject(source = "other/rete")
        reject(r = candidate.copy(version = "1.2.4"))
        reject(r = candidate.copy(prerelease = true))
        assertThrows(InvalidManifest::class.java) {
            UpdateCheck.check(repo, UpdateChannel.STABLE, v("1.2.2"), proxy, "") { _, _ -> error("no request without a key") }
        }
        for (prefix in listOf(proxy, "")) {
            assertThrows(InvalidManifest::class.java) {
                UpdateCheck.check(repo, UpdateChannel.STABLE, v("1.2.2"), prefix, key) { _, api ->
                    if (api) fixtureRelease().toString() else "{}"
                }
            }
        }
    }

    private val brandTemplate = "Acme_Remote_{version}_{profile}_{brand}_{target}"

    private fun newKeyPair(): KeyPair =
        KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()

    private fun spki(keyPair: KeyPair): String =
        Base64.getEncoder().encodeToString(keyPair.public.encoded)

    private fun keyId(keyPair: KeyPair): String {
        val ec = keyPair.public as ECPublicKey
        fun fixed(v: BigInteger): ByteArray {
            val raw = v.toByteArray()
            return when {
                raw.size == 32 -> raw
                raw.size > 32 -> raw.copyOfRange(raw.size - 32, raw.size)
                else -> ByteArray(32 - raw.size) + raw
            }
        }
        val point = byteArrayOf(4) + fixed(ec.w.affineX) + fixed(ec.w.affineY)
        return MessageDigest.getInstance("SHA-256").digest(point).take(16)
            .joinToString("") { "%02x".format(it) }
    }

    private fun envelope(privateKey: PrivateKey, payload: JSONObject): String {
        val body = payload.toString()
        val signature = Signature.getInstance("SHA256withECDSA").run {
            initSign(privateKey)
            update(body.toByteArray(Charsets.UTF_8))
            sign()
        }
        return JSONObject()
            .put("payload", body)
            .put("signature", Base64.getEncoder().encodeToString(signature))
            .toString()
    }

    private fun brandPayload(
        keyId: String,
        assetName: String,
        version: String = "1.2.3",
        brand: String = "acme",
        profile: String = "full",
        channel: String = "stable-acme-full",
        format: String = "rete-update-v1",
    ) = JSONObject()
        .put("format", format)
        .put("repo", repo)
        .put("version", version)
        .put("prerelease", false)
        .put("brand_id", brand)
        .put("profile", profile)
        .put("channel", channel)
        .put("signing_key_id", keyId)
        .put(
            "assets",
            JSONObject().put(assetName, JSONObject().put("size", 3).put("sha256", "ba".repeat(32))),
        )

    private fun brandedRelease(tag: String, vararg assetNames: String): JSONObject {
        val assets = JSONArray()
        for (name in assetNames) {
            assets.put(
                JSONObject()
                    .put("name", name)
                    .put("browser_download_url", "https://github.com/$repo/releases/download/$tag/$name")
                    .put("size", 3),
            )
        }
        return JSONObject()
            .put("tag_name", tag)
            .put("draft", false)
            .put("prerelease", false)
            .put("html_url", "https://github.com/$repo/releases/tag/$tag")
            .put("assets", assets)
    }

    private fun brandIdentity(keyPair: KeyPair): UpdateIdentity =
        UpdateIdentity.fromConfig(brandTemplate, "acme", "stable-acme-full", keyId(keyPair))

    @Test
    fun signingKeyIdMatchesPublisherContract() {
        assertEquals("6f535f155cc4cf495af8e4cfd037e78b", UpdateSigningKeyId.fromPublicKey(fixture.getString("key")))
        assertNull(UpdateSigningKeyId.fromPublicKey("not a key"))
        val generated = newKeyPair()
        assertEquals(keyId(generated), UpdateSigningKeyId.fromPublicKey(spki(generated)))
    }

    @Test
    fun assetTemplatesRenderBaseAndBrandedNames() {
        val base = UpdateIdentity()
        assertTrue(base.isValid())
        assertEquals("Rete_1.2.3_full_android.apk", base.assetName("1.2.3"))
        assertEquals(listOf("Rete_1.2.3_full_android.apk"), base.assetNames("1.2.3"))

        val controller = UpdateIdentity.fromConfig(
            "Rete_{version}_{profile}_{target}",
            "",
            "stable",
            "",
            baseProfile = "controller",
        )
        assertTrue(controller.isValid())
        assertEquals("Rete_1.2.3_controller_android.apk", controller.assetName("1.2.3"))
        assertEquals(listOf("Rete_1.2.3_controller_android.apk"), controller.assetNames("1.2.3"))

        val customBase = UpdateIdentity.fromConfig("Orbit_{version}_{target}", "", "stable", "")
        assertTrue(customBase.isValid())
        assertEquals("Orbit_1.2.3_android.apk", customBase.assetName("1.2.3"))
        assertEquals(listOf("Orbit_1.2.3_android.apk"), customBase.assetNames("1.2.3"))

        val branded = UpdateIdentity.fromConfig(
            brandTemplate,
            "acme",
            "stable-acme-full",
            "1234567890abcdef1234567890abcdef",
        )
        assertTrue(branded.isValid())
        assertEquals("full", branded.profile)
        assertEquals("Acme_Remote_1.2.3_full_acme_android.apk", branded.assetName("1.2.3"))
        assertEquals("Acme_Remote_1.2.3-rc.4_full_acme_android.apk", branded.assetName("1.2.3-rc.4"))

        // An unset build setting falls back to the base template instead of failing.
        assertEquals(
            "Rete_1.2.3_full_android.apk",
            UpdateIdentity.fromConfig("", "", "stable", "").assetName("1.2.3"),
        )

        for (bad in listOf(
            "Rete_{version}.apk",
            "Rete_{version}_{target}_{brand}",
            "Rete_{brand}.{version}_{target}",
            "Rete_{version}_{version}_{target}",
            "Rete_{version}_{target}_{unknown}",
            "Rete/{version}_{target}",
            "Rete_{version}_{target!",
            "Rete_{version}-{profile}_{target}",
            "Rete_{version}_{profile}_{profile}_{target}",
            "Rete_{version}_{profile}",
        )) {
            val identity = UpdateIdentity.fromConfig(bad, "", "stable", "")
            assertFalse(bad, identity.isValid())
            assertNull(bad, identity.assetName("1.2.3"))
        }

        // Branded metadata requires all placeholders, a matching channel and a non-zero key ID.
        assertFalse(
            UpdateIdentity.fromConfig("Rete_{version}_{target}", "acme", "stable-acme-full", "1234567890abcdef1234567890abcdef").isValid(),
        )
        assertFalse(
            UpdateIdentity(brandTemplate, "acme", "controller", "stable-acme-full", "1234567890abcdef1234567890abcdef").isValid(),
        )
        assertFalse(
            UpdateIdentity.fromConfig(brandTemplate, "acme", "stable-beta-full", "1234567890abcdef1234567890abcdef").isValid(),
        )
        assertFalse(
            UpdateIdentity.fromConfig(brandTemplate, "acme", "stable-acme-full", "").isValid(),
        )
        assertFalse(
            UpdateIdentity.fromConfig(brandTemplate, "acme", "stable-acme-full", "0".repeat(32)).isValid(),
        )
        assertNull(UpdateIdentity.profileFromChannel("stable-acme-full", ""))
        assertNull(UpdateIdentity.profileFromChannel("stable-acme", "acme"))
    }

    @Test
    fun baseProfileSelectionPrefersCanonicalNameAndRejectsOtherProfiles() {
        val full = UpdateIdentity()
        val controller = UpdateIdentity.fromConfig(
            "Rete_{version}_{profile}_{target}",
            "",
            "stable",
            "",
            baseProfile = "controller",
        )
        val agent = UpdateIdentity.fromConfig(
            "Rete_{version}_{profile}_{target}",
            "",
            "stable",
            "",
            baseProfile = "agent",
        )
        val fullName = "Rete_1.2.3_full_android.apk"
        val profilelessName = "Rete_1.2.3_android.apk"
        val controllerName = "Rete_1.2.3_controller_android.apk"
        val agentName = "Rete_1.2.3_agent_android.apk"

        val pickedFull = UpdateCheck.pick(
            JSONArray().put(brandedRelease("v1.2.3", profilelessName, controllerName, fullName)),
            UpdateChannel.STABLE,
            v("1.2.2"),
            repo,
            identity = full,
        )!!
        assertEquals(fullName, pickedFull.assetName)

        // Non-canonical / other-profile assets are ignored.
        assertNull(
            UpdateCheck.pick(
                JSONArray().put(brandedRelease("v1.2.3", profilelessName)),
                UpdateChannel.STABLE,
                v("1.2.2"),
                repo,
                identity = full,
            ),
        )
        assertNull(
            UpdateCheck.pick(
                JSONArray().put(brandedRelease("v1.2.3", controllerName, agentName)),
                UpdateChannel.STABLE,
                v("1.2.2"),
                repo,
                identity = full,
            ),
        )
        val pickedController = UpdateCheck.pick(
            JSONArray().put(brandedRelease("v1.2.3", fullName, controllerName)),
            UpdateChannel.STABLE,
            v("1.2.2"),
            repo,
            identity = controller,
        )!!
        assertEquals(controllerName, pickedController.assetName)
        assertNull(
            UpdateCheck.pick(
                JSONArray().put(brandedRelease("v1.2.3", fullName)),
                UpdateChannel.STABLE,
                v("1.2.2"),
                repo,
                identity = controller,
            ),
        )
        val pickedAgent = UpdateCheck.pick(
            JSONArray().put(brandedRelease("v1.2.3", fullName, agentName)),
            UpdateChannel.STABLE,
            v("1.2.2"),
            repo,
            identity = agent,
        )!!
        assertEquals(agentName, pickedAgent.assetName)
    }

    @Test
    fun baseProfileAllowlistFailsClosed() {
        for (profile in listOf("full", "controller", "agent")) {
            val identity = UpdateIdentity.fromConfig(
                "Rete_{version}_{profile}_{target}",
                "",
                "stable",
                "",
                baseProfile = profile,
            )
            assertTrue(profile, identity.isValid())
        }
        for (bad in listOf("relay", "web-console", "bogus", "Controller")) {
            val identity = UpdateIdentity.fromConfig(
                "Rete_{version}_{profile}_{target}",
                "",
                "stable",
                "",
                baseProfile = bad,
            )
            assertFalse(bad, identity.isValid())
            assertNull(bad, identity.assetName("1.2.3"))
            assertTrue(bad, identity.assetNames("1.2.3").isEmpty())
        }
        // Blank BuildConfig values still default to the full profile.
        val blank = UpdateIdentity.fromConfig(
            "Rete_{version}_{profile}_{target}",
            "",
            "stable",
            "",
            baseProfile = " ",
        )
        assertTrue(blank.isValid())
        assertEquals("Rete_1.2.3_full_android.apk", blank.assetName("1.2.3"))
    }

    @Test
    fun brandedPickSelectsRenderedAssetOnly() {
        val identity = brandIdentity(newKeyPair())
        val expected = "Acme_Remote_1.2.3_full_acme_android.apk"
        val other = "Acme_Remote_1.2.3_controller_acme_android.apk"
        val base = "Rete_1.2.3_full_android.apk"
        val picked = UpdateCheck.pick(
            JSONArray().put(brandedRelease("v1.2.3", base, other, expected)),
            UpdateChannel.STABLE,
            v("1.2.2"),
            repo,
            identity = identity,
        )!!
        assertEquals(expected, picked.assetName)
        assertEquals("https://github.com/$repo/releases/download/v1.2.3/$expected", picked.url)

        assertNull(
            UpdateCheck.pick(
                JSONArray().put(brandedRelease("v1.2.3", base, other)),
                UpdateChannel.STABLE,
                v("1.2.2"),
                repo,
                identity = identity,
            ),
        )
        val basePicked = UpdateCheck.pick(
            JSONArray().put(brandedRelease("v1.2.3", base, expected)),
            UpdateChannel.STABLE,
            v("1.2.2"),
            repo,
        )!!
        assertEquals(base, basePicked.assetName)

        val invalid = identity.copy(template = "wrong_{version}_{target}")
        assertNull(
            UpdateCheck.pick(
                JSONArray().put(brandedRelease("v1.2.3", base, expected)),
                UpdateChannel.STABLE,
                v("1.2.2"),
                repo,
                identity = invalid,
            ),
        )
    }

    @Test
    fun brandedManifestBindsBrandProfileChannelKeyAndAsset() {
        val keyPair = newKeyPair()
        val identity = brandIdentity(keyPair)
        val key = spki(keyPair)
        val expected = "Acme_Remote_1.2.3_full_acme_android.apk"
        val candidate = UpdateCheck.pick(
            JSONArray().put(brandedRelease("v1.2.3", expected)),
            UpdateChannel.STABLE,
            v("1.2.2"),
            repo,
            identity = identity,
        )!!
        val payload = brandPayload(keyId(keyPair), expected)
        val verified = UpdateManifest.verify(envelope(keyPair.private, payload), key, repo, candidate, "", identity)
        assertEquals(expected, verified.assetName)
        assertEquals("https://github.com/$repo/releases/download/v1.2.3/$expected", verified.url)
        assertEquals(3L, verified.size)
        assertEquals("ba".repeat(32), verified.sha256)
        assertNull(verified.sums)

        fun rejects(
            mutate: (JSONObject) -> Unit,
            id: UpdateIdentity = identity,
            pub: String = key,
            cand: UpdateRelease = candidate,
        ) {
            val bad = JSONObject(payload.toString()).also(mutate)
            assertThrows(InvalidManifest::class.java) {
                UpdateManifest.verify(envelope(keyPair.private, bad), pub, repo, cand, "", id)
            }
        }
        rejects({ it.put("brand_id", "beta") })
        rejects({ it.put("profile", "controller") })
        rejects({ it.put("channel", "stable-beta-full") })
        rejects({ it.put("signing_key_id", "11".repeat(16)) })
        rejects({ it.remove("signing_key_id") })
        rejects({
            it.put(
                "assets",
                JSONObject().put("Rete_1.2.3_full_android.apk", JSONObject().put("size", 3).put("sha256", "ba".repeat(32))),
            )
        })
        rejects({ it.put("brand_id", "beta") }, id = identity.copy(signingKeyId = "11".repeat(16)))

        val otherKeyPair = newKeyPair()
        assertThrows(InvalidManifest::class.java) {
            UpdateManifest.verify(envelope(keyPair.private, payload), spki(otherKeyPair), repo, candidate, "", identity)
        }
        val baseCandidate = UpdateCheck.pick(
            JSONArray().put(release("v1.2.3", false)),
            UpdateChannel.STABLE,
            v("1.2.2"),
            repo,
        )!!
        assertThrows(InvalidManifest::class.java) {
            UpdateManifest.verify(envelope(keyPair.private, payload), key, repo, baseCandidate, "")
        }
        assertThrows(InvalidManifest::class.java) {
            UpdateManifest.verify(fixture.toString(), fixture.getString("key"), repo, candidate, "", identity)
        }
    }

    @Test
    fun baseManifestAcceptsReteFormatAndCanonicalAsset() {
        val keyPair = newKeyPair()
        val key = spki(keyPair)
        val name = "Rete_1.2.3_full_android.apk"
        val candidate = UpdateCheck.pick(
            JSONArray().put(brandedRelease("v1.2.3", name)),
            UpdateChannel.STABLE,
            v("1.2.2"),
            repo,
        )!!
        val payload = JSONObject()
            .put("format", "rete-update-v1")
            .put("repo", repo)
            .put("version", "1.2.3")
            .put("prerelease", false)
            .put("assets", JSONObject().put(name, JSONObject().put("size", 3).put("sha256", "ba".repeat(32))))
        val verified = UpdateManifest.verify(
            envelope(keyPair.private, payload),
            key, repo, candidate, "",
        )
        assertEquals(name, verified.assetName)
    }

    @Test
    fun baseManifestRejectsBrandFieldsAndCrossProfileAssets() {
        val keyPair = newKeyPair()
        val key = spki(keyPair)
        val full = UpdateIdentity()
        val controller = UpdateIdentity.fromConfig(
            "Rete_{version}_{profile}_{target}",
            "",
            "stable",
            "",
            baseProfile = "controller",
        )
        val fullName = "Rete_1.2.3_full_android.apk"
        val controllerName = "Rete_1.2.3_controller_android.apk"
        fun payload(vararg names: String) = JSONObject()
            .put("format", "rete-update-v1")
            .put("repo", repo)
            .put("version", "1.2.3")
            .put("prerelease", false)
            .put(
                "assets",
                JSONObject().apply {
                    for (name in names) {
                        put(name, JSONObject().put("size", 3).put("sha256", "ba".repeat(32)))
                    }
                },
            )
        val fullCandidate = UpdateCheck.pick(
            JSONArray().put(brandedRelease("v1.2.3", fullName, controllerName)),
            UpdateChannel.STABLE,
            v("1.2.2"),
            repo,
            identity = full,
        )!!
        val verified = UpdateManifest.verify(
            envelope(keyPair.private, payload(fullName)),
            key, repo, fullCandidate, "",
        )
        assertEquals(fullName, verified.assetName)

        // Base manifests must not carry white-label brand/profile/channel/key fields.
        for (field in listOf("brand_id", "profile", "channel", "signing_key_id")) {
            val branded = payload(fullName).put(field, "acme")
            assertThrows(field, InvalidManifest::class.java) {
                UpdateManifest.verify(envelope(keyPair.private, branded), key, repo, fullCandidate, "")
            }
        }

        // A manifest without the compiled profile asset is rejected, and a
        // controller candidate cannot verify under the full build identity.
        assertThrows(InvalidManifest::class.java) {
            UpdateManifest.verify(envelope(keyPair.private, payload(controllerName)), key, repo, fullCandidate, "")
        }
        val controllerCandidate = UpdateCheck.pick(
            JSONArray().put(brandedRelease("v1.2.3", fullName, controllerName)),
            UpdateChannel.STABLE,
            v("1.2.2"),
            repo,
            identity = controller,
        )!!
        assertEquals(controllerName, controllerCandidate.assetName)
        assertEquals(
            controllerName,
            UpdateManifest.verify(
                envelope(keyPair.private, payload(fullName, controllerName)),
                key, repo, controllerCandidate, "", controller,
            ).assetName,
        )
        assertThrows(InvalidManifest::class.java) {
            UpdateManifest.verify(
                envelope(keyPair.private, payload(fullName, controllerName)),
                key, repo, controllerCandidate, "", full,
            )
        }
    }

    @Test
    fun manifestAcceptsReteFormatOnly() {
        val keyPair = newKeyPair()
        val identity = brandIdentity(keyPair)
        val key = spki(keyPair)
        val expected = "Acme_Remote_1.2.3_full_acme_android.apk"
        val candidate = UpdateCheck.pick(
            JSONArray().put(brandedRelease("v1.2.3", expected)),
            UpdateChannel.STABLE,
            v("1.2.2"),
            repo,
            identity = identity,
        )!!
        val verified = UpdateManifest.verify(
            envelope(keyPair.private, brandPayload(keyId(keyPair), expected, format = "rete-update-v1")),
            key, repo, candidate, "", identity,
        )
        assertEquals(expected, verified.assetName)
        val unknown = envelope(
            keyPair.private,
            brandPayload(keyId(keyPair), expected, format = "other-update-v1"),
        )
        assertThrows(InvalidManifest::class.java) {
            UpdateManifest.verify(unknown, key, repo, candidate, "", identity)
        }
    }

    @Test
    fun brandedCheckVerifiesManifestAndRequiresKey() {
        val keyPair = newKeyPair()
        val identity = brandIdentity(keyPair)
        val expected = "Acme_Remote_1.2.3_full_acme_android.apk"
        val signed = envelope(keyPair.private, brandPayload(keyId(keyPair), expected))
        val hint = brandedRelease("v1.2.3", expected).put("digest", "sha256:" + "ab".repeat(32))
        val calls = mutableListOf<String>()
        val found = UpdateCheck.check(repo, UpdateChannel.STABLE, v("1.2.2"), "", spki(keyPair), identity) { url, api ->
            calls.add(url)
            if (api) hint.toString() else signed
        }!!
        assertEquals(expected, found.assetName)
        assertEquals("ba".repeat(32), found.sha256)
        assertEquals(2, calls.size)
        assertTrue(calls[1].endsWith("/Rete-update.json"))

        assertThrows(InvalidManifest::class.java) {
            UpdateCheck.check(repo, UpdateChannel.STABLE, v("1.2.2"), "", "", identity) { _, _ ->
                error("no request without a key")
            }
        }
        assertThrows(InvalidManifest::class.java) {
            UpdateCheck.check(
                repo,
                UpdateChannel.STABLE,
                v("1.2.2"),
                "",
                spki(keyPair),
                identity.copy(signingKeyId = "11".repeat(16)),
            ) { _, api -> if (api) hint.toString() else signed }
        }
    }

    /** 更新的设置：默认正式版、自动检查，记得住；认不出来的通道当作正式版 */
    @Test
    fun settings() {
        val def = Settings.parse(JSONObject())
        assertEquals(UpdateChannel.STABLE, def.updateChannel)
        assertTrue(def.checkUpdates)
        assertEquals("", def.updateProxy)
        assertEquals("", Settings.parse(JSONObject().put("updateProxy", "http://example.org")).updateProxy)
        val custom = Settings(updateChannel = UpdateChannel.PRERELEASE, updateProxy = UpdateProxy.GH_PROXY, checkUpdates = false)
        assertEquals(custom, Settings.parse(custom.toJson()))
        assertEquals(UpdateChannel.STABLE, Settings.parse(JSONObject().put("updateChannel", "beta")).updateChannel)
    }
}
