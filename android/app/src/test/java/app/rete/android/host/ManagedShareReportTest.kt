package app.rete.android.host

// JVM fixture entry point. Each line is an unmodified production wire payload.
fun main() {
    val target = MobileReportEnvelope("org", "site", "device", 1, 1, 1)
    val firstToken = "private-first"
    val secondToken = "private-second"
    val pending = ShareReadiness().request(firstToken)
    val approved = pending.approve(firstToken)
    val sharing = approved.start(firstToken)
    val stopped = sharing.stop(firstToken)
    val regranted = stopped.request(secondToken)
    val second = regranted.approve(secondToken).start(secondToken)

    val enabled = InputAccessCheck(enabled = true, checkedAtMillis = 1_000L)
    val disabled = InputAccessCheck(enabled = false, checkedAtMillis = 11_000L)
    val validReports = listOf(
        ManagedShareReport.Share.observe(target, 1, pending, true, null, 1_000),
        ManagedShareReport.Share.observe(target.copy(sequence = 2), 1, approved, true, enabled, 1_000),
        ManagedShareReport.Share.observe(target.copy(sequence = 3), 1, sharing, true, enabled, 1_000),
        ManagedShareReport.Share.observe(target.copy(sequence = 4), 1, sharing, false, enabled, 1_001),
        ManagedShareReport.Share.observe(target.copy(sequence = 5), 1, sharing, true, enabled, 11_000),
        ManagedShareReport.Share.observe(target.copy(sequence = 6), 1, sharing, true, disabled, 11_000),
        checkNotNull(ManagedShareReport.Share.stopped(target.copy(sequence = 7), 1, sharing, stopped, true)),
        ManagedShareReport.Share.observe(target.copy(sequence = 8), 1, sharing, true, enabled, 1_000),
        ManagedShareReport.Share.observe(
            target.copy(sequence = 9), 2, regranted.approve(firstToken).start(firstToken), true, null, 11_000,
        ),
        ManagedShareReport.Share.observe(target.copy(sequence = 10), 2, second, true, disabled, 11_000),
        ManagedShareReport.Share.observe(target.copy(generation = 2), 1, ShareReadiness(), true, null, 11_000),
        ManagedShareReport.Controller(target.copy(generation = 2, observationEpoch = 2)),
    )

    check(ManagedShareReport.Share.stopped(target, 1, sharing, sharing.stop(secondToken), true) == null)
    check(ManagedShareReport.Share.stopped(target, 1, stopped, stopped, true) == null)
    check(stopped.approve(firstToken).start(firstToken) == stopped)
    check(runCatching { target.copy(deviceId = "invalid\"id") }.exceptionOrNull() is IllegalArgumentException)
    check(runCatching { target.copy(sequence = 9_007_199_254_740_992L) }.exceptionOrNull() is IllegalArgumentException)
    check(runCatching {
        ManagedShareReport.Share.observe(target, 0, sharing, true, enabled, 1_000)
    }.exceptionOrNull() is IllegalArgumentException)

    for (report in validReports) {
        println(report.toJson())
    }
}
