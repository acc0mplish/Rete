package app.rete.android.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ShareReadinessTest {
    @Test
    fun cancelledConsentCannotStartWhenItsResultArrivesLate() {
        val cancelled = ShareReadiness().request("first").cancel("first")
        assertEquals(ShareReadiness(), cancelled)
        assertEquals(cancelled, cancelled.approve("first").start("first"))
    }

    @Test
    fun stoppedApprovalCannotBeUsedByDelayedServiceStart() {
        val approved = ShareReadiness().request("first").approve("first")
        val stopped = approved.stop("first")
        assertEquals(ShareReadiness(), stopped)
        assertEquals(stopped, stopped.start("first"))
    }

    @Test
    fun staleStopCannotEndNextSessionAndOldConsentCannotRestartIt() {
        val first = ShareReadiness().request("first").approve("first").start("first")
        val stopped = first.stop("first")
        assertEquals(stopped, stopped.approve("first").start("first"))
        val second = stopped.request("second").approve("second").start("second")
        assertTrue(second.matches("second", SharePhase.SHARING))
        assertEquals(second, second.stop("first"))
        assertEquals(second, second.request("third"))
    }

    @Test
    fun replacedRequestIgnoresLateConsentAndCancellation() {
        val next = ShareReadiness().request("first").request("second")
        assertEquals(next, next.approve("first"))
        assertEquals(next, next.cancel("first"))
        assertEquals(next, next.start("second"))
    }

    @Test
    fun backgroundAndExpiredSamplesRemainLastChecks() {
        val lastCheck = InputAccessCheck(enabled = false, checkedAtMillis = 1_000L)
        assertTrue(lastCheck.isCurrent(resumed = true, nowMillis = 10_999L))
        assertFalse(lastCheck.isCurrent(resumed = false, nowMillis = 1_001L))
        assertFalse(lastCheck.isCurrent(resumed = true, nowMillis = 11_000L))
        assertFalse(lastCheck.isCurrent(resumed = true, nowMillis = 999L))
        assertFalse(lastCheck.enabled)
    }
}
