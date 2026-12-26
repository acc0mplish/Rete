package app.airhand.android.core

import org.json.JSONObject
import java.io.IOException
import java.net.URI
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.Signature
import java.security.spec.X509EncodedKeySpec
import kotlin.io.encoding.Base64

/** 只在编入更新公钥时提供加速。前缀后直接拼完整 GitHub URL，不接受凭据、查询参数、片段或转义。 */
object UpdateProxy {
    const val GH_PROXY = "https://gh-proxy.org/"
    private val pattern = Regex("""https://[A-Za-z0-9.:\[\]-]+(?:/[A-Za-z0-9._~/-]*)?""")

    fun normalize(value: String): String? {
        val raw = value.trim()
        if (raw.isEmpty()) return ""
        if (raw.length > 512 || !pattern.matches(raw)) return null
        val uri = runCatching { URI(raw) }.getOrNull() ?: return null
        if (uri.host.isNullOrEmpty() || uri.rawAuthority.endsWith(':') ||
            (uri.port != -1 && uri.port !in 1..65535) || uri.path.split('/').any { it == ".." || it == "." }
        ) return null
        return (raw.trimEnd('/') + "/").takeIf { it.length <= 512 }
    }
}

internal class InvalidManifest : IOException("missing or invalid signed update manifest")

/** Brand update key ID contract: first 16 bytes of SHA-256 over the raw uncompressed P-256 point. */
internal object UpdateSigningKeyId {
    private val P256_SPKI_PREFIX = byteArrayOf(
        0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86.toByte(), 0x48, 0xce.toByte(), 0x3d, 0x02, 0x01,
        0x06, 0x08, 0x2a, 0x86.toByte(), 0x48, 0xce.toByte(), 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
    )

    fun fromPublicKey(key: String): String? = try {
        val der = Base64.decode(key)
        if (der.size != P256_SPKI_PREFIX.size + 65 ||
            !der.copyOfRange(0, P256_SPKI_PREFIX.size).contentEquals(P256_SPKI_PREFIX)
        ) {
            null
        } else {
            val point = der.copyOfRange(P256_SPKI_PREFIX.size, der.size)
            if (point[0] != 0x04.toByte()) {
                null
            } else {
                MessageDigest.getInstance("SHA-256").digest(point).take(16)
                    .joinToString("") { "%02x".format(it) }
            }
        }
    } catch (_: Exception) {
        null
    }
}

/** 和桌面版 update/manifest.rs 共用 .github/scripts/sign-update.mjs 签出的清单。 */
internal val MANIFEST_FORMATS = setOf("rete-update-v1", "airhand-update-v1")

internal object UpdateManifest {
    /**
     * First verifies the payload UTF-8 signature, then binds repository, version, asset name and
     * (for white-label builds) brand, profile, channel and signing key ID. Mirrors the desktop
     * `rete-update-v1` verifier and accepts the legacy `airhand-update-v1` format for one major;
     * base manifests keep the original shape and reject brand fields.
     */
    fun verify(
        text: String,
        key: String,
        repo: String,
        candidate: UpdateRelease,
        proxy: String,
        identity: UpdateIdentity = UpdateIdentity(),
        suffix: String = UpdateCheck.ASSET_SUFFIX,
    ): UpdateRelease {
        try {
            require(identity.isValid())
            val envelope = JSONObject(text)
            val payload = envelope.getString("payload")
            val publicKey = KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(Base64.decode(key)))
            val verifier = Signature.getInstance("SHA256withECDSA")
            verifier.initVerify(publicKey)
            verifier.update(payload.toByteArray(Charsets.UTF_8))
            require(verifier.verify(Base64.decode(envelope.getString("signature"))))

            val signed = JSONObject(payload)
            require(signed.getString("format") in MANIFEST_FORMATS && signed.getString("repo") == repo)
            val version = signed.getString("version")
            require(version == candidate.version && signed.getBoolean("prerelease") == candidate.prerelease)
            val name = if (identity.branded) {
                val keyId = requireNotNull(UpdateSigningKeyId.fromPublicKey(key))
                require(identity.signingKeyId.equals(keyId, ignoreCase = true))
                require(signed.getString("brand_id") == identity.brand)
                require(signed.getString("profile") == identity.profile)
                require(signed.getString("channel") == identity.channel)
                require(signed.getString("signing_key_id").equals(keyId, ignoreCase = true))
                requireNotNull(identity.assetName(version, suffix))
            } else {
                for (field in listOf("brand_id", "profile", "channel", "signing_key_id")) {
                    require(!signed.has(field) || signed.isNull(field))
                }
                val names = identity.assetNames(version, suffix)
                require(candidate.assetName in names)
                candidate.assetName
            }
            require(name == candidate.assetName)
            val file = signed.getJSONObject("assets").getJSONObject(name)
            val size = file.getLong("size")
            require(size in 1..Updater.MAX_SIZE)
            val digest = requireNotNull(UpdateCheck.digest("sha256:${file.getString("sha256")}"))
            val releases = "https://github.com/$repo/releases"
            return UpdateRelease(
                version, candidate.prerelease, "$releases/tag/v$version", name,
                "$proxy$releases/download/v$version/$name", size, digest, null,
            )
        } catch (_: Exception) {
            throw InvalidManifest()
        }
    }
}
