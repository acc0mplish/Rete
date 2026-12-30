package app.rete.android.host

internal const val MAX_SAFE_INTEGER = 9_007_199_254_740_991L
private val identifier = Regex("[A-Za-z0-9][A-Za-z0-9._:-]{0,127}")

internal data class MobileReportEnvelope(
    val organizationId: String,
    val siteId: String,
    val deviceId: String,
    val generation: Long,
    val observationEpoch: Long,
    val sequence: Long,
) {
    init {
        require(identifier.matches(organizationId) && identifier.matches(siteId) && identifier.matches(deviceId))
        require(generation in 1..MAX_SAFE_INTEGER)
        require(observationEpoch in 1..MAX_SAFE_INTEGER)
        require(sequence in 1..MAX_SAFE_INTEGER)
    }

    // Validated identifiers are safe to embed in JSON strings.
    internal fun jsonFields(): String =
        """"organizationId":"$organizationId","siteId":"$siteId","deviceId":"$deviceId",""" +
            """"generation":$generation,"observationEpoch":$observationEpoch,"sequence":$sequence,"platform":"android""""
}

internal sealed class ManagedShareReport {
    abstract fun toJson(): String

    internal class Controller(private val envelope: MobileReportEnvelope) : ManagedShareReport() {
        override fun toJson(): String = """{${envelope.jsonFields()},"role":"controller"}"""
    }

    internal class Share private constructor(
        private val envelope: MobileReportEnvelope,
        private val shareGeneration: Long,
        private val phase: String,
        private val resumed: Boolean,
        private val accessibility: String,
    ) : ManagedShareReport() {
        init {
            require(shareGeneration in 1..MAX_SAFE_INTEGER)
        }

        override fun toJson(): String =
            """{${envelope.jsonFields()},"role":"share","shareGeneration":$shareGeneration,""" +
                """"phase":"$phase","resumed":$resumed,"accessibility":"$accessibility"}"""

        companion object {
            fun observe(
                envelope: MobileReportEnvelope,
                shareGeneration: Long,
                readiness: ShareReadiness,
                resumed: Boolean,
                inputAccess: InputAccessCheck?,
                nowMillis: Long,
            ): Share = observePhase(envelope, shareGeneration, readiness.phase, resumed, inputAccess, nowMillis)

            fun observePhase(
                envelope: MobileReportEnvelope,
                shareGeneration: Long,
                phase: SharePhase?,
                resumed: Boolean,
                inputAccess: InputAccessCheck?,
                nowMillis: Long,
            ): Share {
                val accessibility = when {
                    inputAccess == null || !inputAccess.isCurrent(resumed, nowMillis) -> "unknown"
                    inputAccess.enabled -> "enabled"
                    else -> "disabled"
                }
                return Share(envelope, shareGeneration, phase?.name?.lowercase() ?: "unknown", resumed, accessibility)
            }

            fun stopped(
                envelope: MobileReportEnvelope,
                shareGeneration: Long,
                before: ShareReadiness,
                after: ShareReadiness,
                resumed: Boolean,
            ): Share? {
                if (before.phase == null || after != ShareReadiness()) return null
                return stopped(envelope, shareGeneration, resumed)
            }

            fun stopped(envelope: MobileReportEnvelope, shareGeneration: Long, resumed: Boolean): Share =
                Share(envelope, shareGeneration, "stopped", resumed, "unknown")
        }
    }
}
