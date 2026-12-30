package app.rete.android.host

internal object ManagedShareObservationTest {
    @JvmStatic
    fun main(args: Array<String>) {
        val host = HostState
        val first = MobileReportEnvelope("org", "site", "device", 1, 1, 1)
        checkInputOrdering(first)
        var now = 10_000L
        val original = ManagedShareObservation(first, 1) { now }
        val replacement = ManagedShareObservation(first.copy(generation = 2, observationEpoch = 2), 1) { now }
        val reports = mutableListOf<ManagedShareReport.Share>()

        check(host.changeShare { it.request("private-personal") })
        host.observeManagedShare(original)
        check(host.changeShare { it.approve("private-personal") })
        check(host.changeShare { it.stop("private-personal") })
        check(original.drain().isEmpty())

        check(host.changeShare { it.request("private-cancel") })
        check(!host.changeShare { it.request("private-cancel") })
        check(host.changeShare("private-reason") { it.cancel("private-cancel") })
        check(!host.changeShare { it.approve("private-cancel") })
        check(host.value.stoppedReason == "private-reason")

        original.updateInput(true, InputAccessCheck(true, now))
        check(host.changeShare { it.request("private-share") })
        check(host.changeShare { it.approve("private-share") })
        check(host.changeShare { it.start("private-share") })
        check(host.value.running)
        check(host.changeShare { it.stop("private-share") })
        check(!host.value.running)

        check(host.changeShare { it.request("private-old") })
        check(host.changeShare { it.request("private-new") })
        check(!host.changeShare { it.approve("private-old") })
        check(!host.changeShare { it.stop("private-old") })
        reports += original.drain()
        check(reports.size == 9)
        check(original.drain().isEmpty())

        check(host.changeShare { it.request("private-before-replacement") })
        host.observeManagedShare(replacement)
        check(original.drain().isEmpty())
        check(host.changeShare { it.approve("private-before-replacement") })
        check(host.changeShare { it.stop("private-before-replacement") })
        check(replacement.drain().isEmpty())

        replacement.updateInput(true, InputAccessCheck(true, now))
        check(host.changeShare { it.request("private-replacement") })
        replacement.updateInput(true, InputAccessCheck(true, now))
        check(!host.changeShare { it.approve("private-before-replacement") })
        check(!host.changeShare { it.stop("private-before-replacement") })
        check(host.changeShare { it.approve("private-replacement") })
        now += 10_000L
        check(host.changeShare { it.start("private-replacement") })
        reports += replacement.drain()
        check(reports.size == 12)
        fun update(resumed: Boolean, access: InputAccessCheck?, expected: String) {
            replacement.updateInput(resumed, access)
            val report = replacement.drain().single()
            val json = report.toJson()
            check(json.contains("\"accessibility\":\"$expected\""))
            check(json.contains("\"resumed\":$resumed"))
            reports += report
        }
        val grant = InputAccessCheck(true, now)
        update(true, grant, "enabled")
        update(true, InputAccessCheck(false, now), "disabled")
        original.updateInput(true, grant)
        check(original.drain().isEmpty() && replacement.drain().isEmpty())
        update(true, InputAccessCheck(true, ++now), "enabled")
        update(false, null, "unknown")
        update(true, null, "unknown")
        update(true, InputAccessCheck(true, ++now), "enabled")
        now += 10_000L
        update(true, grant, "unknown")
        update(true, InputAccessCheck(true, now), "enabled")
        update(true, null, "unknown")
        check(host.changeShare { it.stop("private-replacement") })
        replacement.updateInput(true, InputAccessCheck(true, now))
        reports += replacement.drain()
        check(reports.size == 22)

        check(host.changeShare { it.request("private-buffered") })
        check(host.changeShare { it.approve("private-buffered") })
        check(host.changeShare { it.start("private-buffered") })
        replacement.updateInput(true, InputAccessCheck(true, now))
        host.observeManagedShare(null)
        replacement.updateInput(true, InputAccessCheck(true, now))
        check(replacement.drain().isEmpty())
        check(runCatching { host.observeManagedShare(replacement) }.isFailure)
        check(host.changeShare { it.stop("private-buffered") })
        check(host.changeShare { it.request("private-detached") })
        check(host.changeShare { it.cancel("private-detached") })
        check(replacement.drain().isEmpty())
        reports.forEach { println(it.toJson()) }
    }

    private fun checkInputOrdering(first: MobileReportEnvelope) {
        val observation = ManagedShareObservation(first, 1) { 3_000L }
        observation.attach()
        observation.record(SharePhase.REQUESTING, true)
        observation.record(SharePhase.APPROVED, false)
        observation.record(SharePhase.SHARING, false)
        observation.drain()
        fun expect(enabled: Boolean?, at: Long, expected: String, resumed: Boolean = true) {
            observation.updateInput(resumed, enabled?.let { InputAccessCheck(it, at) })
            val json = observation.drain().single().toJson()
            check(json.contains("\"accessibility\":\"$expected\""))
            check(json.contains("\"resumed\":$resumed"))
        }
        expect(true, 1_000L, "enabled")
        expect(false, 2_000L, "unknown", resumed = false)
        expect(true, 1_500L, "unknown")
        expect(null, 0L, "unknown", resumed = false)
        expect(true, 2_000L, "unknown")
        expect(false, 2_000L, "disabled")
        expect(true, 1_000L, "unknown")
        expect(true, 1_999L, "unknown")
        expect(true, 2_000L, "unknown")
        expect(true, 2_001L, "enabled")
        expect(false, 2_001L, "disabled")
        expect(true, 2_001L, "unknown")
        expect(true, 2_500L, "unknown", resumed = false)
        expect(true, 2_500L, "unknown")
        expect(true, 2_501L, "enabled")
        expect(null, 0L, "unknown")
        expect(true, 2_501L, "unknown")
        expect(true, 3_000L, "enabled")
        observation.detach()
    }
}
