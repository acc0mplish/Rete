package app.rete.android.host

/**
 * One explicitly selected registration and observation epoch. Consume snapshots with [drain].
 * The caller supplies starting counters and elapsed time in the same domain as its access check.
 */
internal class ManagedShareObservation(
    private val firstReport: MobileReportEnvelope,
    firstShareGeneration: Long,
    private val elapsedMillis: () -> Long,
) {
    init {
        require(firstShareGeneration in 1..MAX_SAFE_INTEGER)
    }

    private val pending = mutableListOf<ManagedShareReport.Share>()
    private var nextSequence = firstReport.sequence
    private var nextShareGeneration = firstShareGeneration
    private var activeShare: Long? = null
    private var sharing = false
    private var attachedOnce = false
    private var detached = false
    private var resumed = false
    private var inputAccess: InputAccessCheck? = null
    // The elapsed-time ordering belongs to this registration and observation epoch.
    private var latestCheckMillis = -1L

    @Synchronized
    internal fun attach() {
        check(!attachedOnce && !detached) { "Use a fresh observation when selecting a registration" }
        attachedOnce = true
    }

    @Synchronized
    internal fun detach() {
        detached = true
        sharing = false
        activeShare = null
        resumed = false
        inputAccess = null
        pending.clear()
    }

    @Synchronized
    fun updateInput(resumed: Boolean, check: InputAccessCheck?) {
        if (detached) return
        val generation = activeShare
        val sequence = nextSequence
        val now = if (check != null) runCatching(elapsedMillis).getOrNull() else null
        if (detached || generation != activeShare || sequence != nextSequence) return
        this.resumed = resumed
        inputAccess = when {
            check == null || now == null || check.checkedAtMillis !in 0L..now -> null
            check.checkedAtMillis < latestCheckMillis -> null
            check.checkedAtMillis == latestCheckMillis && check.enabled && inputAccess?.enabled != true -> null
            else -> {
                latestCheckMillis = check.checkedAtMillis
                check.takeIf { resumed }
            }
        }
        if (sharing) enqueue(SharePhase.SHARING, now)
    }

    @Synchronized
    fun drain(): List<ManagedShareReport.Share> = pending.toList().also { pending.clear() }

    @Synchronized
    internal fun record(phase: SharePhase?, newRequest: Boolean) {
        if (!attachedOnce || detached) return
        if (newRequest || phase == null) {
            activeShare?.let { generation ->
                nextEnvelope()?.let { pending.add(ManagedShareReport.Share.stopped(it, generation, resumed)) }
            }
            activeShare = null
        }
        if (newRequest && nextShareGeneration <= MAX_SAFE_INTEGER) {
            activeShare = nextShareGeneration++
        }
        sharing = activeShare != null && phase == SharePhase.SHARING
        enqueue(phase)
    }

    private fun enqueue(phase: SharePhase?, checkedNow: Long? = null) {
        val generation = activeShare ?: return
        val envelope = nextEnvelope() ?: return
        val check = inputAccess
        val now = if (check == null) null else checkedNow ?: runCatching(elapsedMillis).getOrNull()
        if (detached || activeShare != generation || nextSequence != envelope.sequence + 1) return
        pending.add(ManagedShareReport.Share.observePhase(
            envelope, generation, phase, resumed, check.takeIf { now != null }, now ?: 0,
        ))
    }

    private fun nextEnvelope(): MobileReportEnvelope? =
        if (nextSequence <= MAX_SAFE_INTEGER) firstReport.copy(sequence = nextSequence++) else null
}
