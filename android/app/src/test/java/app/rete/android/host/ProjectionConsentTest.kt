package app.rete.android.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class ProjectionConsentTest {
    @Test
    fun deniedAndReplacedRequestsCannotClaimProjection() {
        val pending = ShareReadiness().request("denied")
        val denied = pending.cancel("denied")
        val approved = denied.request("current").approve("current")
        val replay = ProjectionConsent()

        assertSame(pending, pending.claim("denied", replay))
        assertSame(denied, denied.approve("denied").claim("denied", replay))
        assertSame(approved, approved.cancel("denied").approve("denied").claim("denied", replay))
    }

    @Test
    fun cancellationDuringAcquisitionBlocksCaptureAndPreservesReplacement() {
        for (systemStop in listOf(false, true)) {
            val owner = ProjectionConsent()
            var state = ShareReadiness().request("first").approve("first").claim("first", owner)
            assertTrue(state.owns(owner))

            val createProjection = {
                val stopped = if (systemStop) state.stop(owner) else state.stop("first")
                assertEquals(ShareReadiness(), stopped.start(owner))
                state = stopped.request("second").approve("second")
            }
            createProjection()
            val replacement = state
            assertSame(replacement, state.start(owner).stop(owner))
            val next = ProjectionConsent()
            assertTrue(replacement.claim("second", next).start(next).matches("second", SharePhase.SHARING))
        }
    }

    @Test
    fun duplicateDeliveryAndRetiredOwnerCannotRestartOrStopNextCapture() {
        val first = ProjectionConsent()
        val duplicate = ProjectionConsent()
        val claimed = ShareReadiness().request("first").approve("first").claim("first", first)
        assertSame(claimed, claimed.claim("first", duplicate))
        assertSame(claimed, claimed.start(duplicate))
        val sharing = claimed.start(first)
        assertTrue(sharing.matches("first", SharePhase.SHARING))
        assertSame(sharing, sharing.start(first).claim("first", duplicate))

        val stopped = sharing.stop(first)
        assertSame(stopped, stopped.claim("first", duplicate).start(first))
        val next = ProjectionConsent()
        val replacement = stopped.request("second").approve("second").claim("second", next).start(next)
        assertSame(replacement, replacement.stop(first))
        assertTrue(replacement.matches("second", SharePhase.SHARING))
    }
}
