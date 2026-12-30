package app.rete.android.host

/** Called on the service main thread. External operations can invalidate the current attempt. */
internal class ProjectionLifecycle<P : Any>(
    private val claim: (String, ProjectionConsent) -> Boolean,
    private val owns: (ProjectionConsent) -> Boolean,
    private val promote: (ProjectionConsent) -> Boolean,
    private val register: (P, () -> Unit) -> Unit,
    private val enqueue: (() -> Unit) -> Boolean,
    private val release: (P) -> Unit,
    private val capture: (ProjectionConsent, P) -> Unit,
    private val cleanup: (ProjectionConsent, Stop) -> Unit,
    private val finish: () -> Unit,
) {
    enum class Stop { CANCELLED, PERMISSION, SYSTEM }

    private var owner: ProjectionConsent? = null
    private var stopping = false
    private var destroyed = false
    var projection: P? = null
        private set
    val active get() = owner != null

    fun isCurrent(candidate: ProjectionConsent): Boolean = owner === candidate && owns(candidate)

    fun start(token: String, foreground: () -> Unit, acquire: () -> P?): Boolean {
        if (active || stopping || destroyed) return false
        val attempt = ProjectionConsent()
        if (!claim(token, attempt)) return false
        owner = attempt
        if (!checkCurrent(attempt)) return true
        if (runCatching(foreground).isFailure) {
            stop(attempt, Stop.PERMISSION)
            return true
        }
        if (!checkCurrent(attempt)) return true
        val acquired = runCatching(acquire).getOrNull()
        if (owner !== attempt) {
            acquired?.let(release)
            return true
        }
        projection = acquired
        if (!checkCurrent(attempt)) return true
        if (acquired == null || runCatching {
                register(acquired) { stop(attempt, Stop.SYSTEM) }
            }.isFailure) {
            stop(attempt, Stop.PERMISSION)
            return true
        }
        if (!checkCurrent(attempt)) return true
        // A system stop queued during registration must run before capture.
        if (!enqueue {
                if (checkCurrent(attempt) && promote(attempt) && checkCurrent(attempt)) {
                    capture(attempt, acquired)
                } else {
                    stop(attempt, Stop.CANCELLED)
                }
            }) stop(attempt, Stop.PERMISSION)
        return true
    }

    private fun checkCurrent(attempt: ProjectionConsent): Boolean {
        if (isCurrent(attempt)) return true
        stop(attempt, Stop.CANCELLED)
        return false
    }

    fun stop(): Boolean = owner?.let { stop(it, Stop.CANCELLED) } ?: false

    fun destroy() {
        destroyed = true
        stop()
    }

    private fun stop(attempt: ProjectionConsent, cause: Stop): Boolean {
        if (owner !== attempt) return false
        owner = null
        stopping = true
        val acquired = projection
        projection = null
        try {
            cleanup(attempt, cause)
        } finally {
            try {
                acquired?.let(release)
            } finally {
                try {
                    finish()
                } finally {
                    stopping = false
                }
            }
        }
        return true
    }
}
