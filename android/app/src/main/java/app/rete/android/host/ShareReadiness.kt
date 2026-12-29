package app.rete.android.host

internal enum class SharePhase { REQUESTING, APPROVED, SHARING }

internal data class ShareReadiness(
    val token: String? = null,
    val phase: SharePhase? = null,
) {
    fun request(token: String): ShareReadiness =
        if (phase == null || phase == SharePhase.REQUESTING) ShareReadiness(token, SharePhase.REQUESTING) else this

    fun approve(token: String): ShareReadiness =
        if (matches(token, SharePhase.REQUESTING)) copy(phase = SharePhase.APPROVED) else this

    fun start(token: String): ShareReadiness =
        if (matches(token, SharePhase.APPROVED)) copy(phase = SharePhase.SHARING) else this

    fun cancel(token: String): ShareReadiness =
        if (matches(token, SharePhase.REQUESTING)) stop(token) else this

    fun stop(token: String): ShareReadiness =
        if (this.token == token) ShareReadiness() else this

    fun matches(token: String, phase: SharePhase): Boolean = this.token == token && this.phase == phase
}

internal data class InputAccessCheck(val enabled: Boolean, val checkedAtMillis: Long) {
    fun isCurrent(resumed: Boolean, nowMillis: Long): Boolean =
        resumed && nowMillis - checkedAtMillis in 0L until 10_000L
}
