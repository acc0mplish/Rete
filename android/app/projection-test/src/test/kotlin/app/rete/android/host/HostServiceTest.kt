package app.rete.android.host

import android.app.Service
import android.content.Intent
import android.os.Looper
import app.rete.android.R
import app.rete.android.ReteApp
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ServiceController
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE, application = ReteApp::class, shadows = [ProjectionManagerShadow::class])
@LooperMode(LooperMode.Mode.PAUSED)
class HostServiceTest {
    private val controllers = mutableListOf<ServiceController<HostService>>()
    private lateinit var service: HostService
    private var startId = 0

    @Before
    fun setUp() {
        HostState.changeShare { ShareReadiness() }
        HostState.update { HostStatus() }
        ProjectionManagerShadow.requests = 0
        ScreenCapture.starts = 0
        ScreenCapture.releases = 0
        service = createService()
    }

    @After
    fun tearDown() {
        controllers.asReversed().forEach { it.destroy() }
        idle()
        ProjectionManagerShadow.consentData = null
        ProjectionManagerShadow.endpoint = null
    }

    @Test fun nullRestartAndMissingOrStaleTokenLeaveConsentUnclaimed() {
        approve("current")
        val pending = HostState.share
        val data = projectionResult()
        deliver(null)
        deliver(start(data = data))
        deliver(start("stale", data))
        idle()
        assertSame(pending, HostState.share)
        assertNull(shadowOf(service).lastForegroundNotification)
        assertEquals(0, ProjectionManagerShadow.requests)
        assertEquals(0, ScreenCapture.starts)
    }

    @Test fun currentResultWaitsForExplicitApproval() {
        assertTrue(HostState.changeShare { it.request("current") })
        val pending = HostState.share
        assertTrue(pending.matches("current", SharePhase.REQUESTING))
        val intent = start("current", projectionResult())
        val endpoint = checkNotNull(ProjectionManagerShadow.endpoint)
        deliver(intent)
        idle()
        assertSame(pending, HostState.share)
        assertNull(shadowOf(service).lastForegroundNotification)
        assertEquals(0, ProjectionManagerShadow.requests)
        assertEquals(0, endpoint.releases)
        assertEquals(0, ScreenCapture.starts)

        assertTrue(HostState.changeShare { it.approve("current") })
        deliver(intent)
        idle()
        assertTrue(HostState.share.matches("current", SharePhase.SHARING))
        assertEquals(1, ProjectionManagerShadow.requests)
        assertEquals(1, ScreenCapture.starts)
    }

    @Test fun missingResultIntentClearsClaimAndRejectsLaterReplay() {
        approve("current")
        deliver(start("current"))
        assertPermissionStop()
        assertEquals(0, ProjectionManagerShadow.requests)

        deliver(start("current", projectionResult()))
        idle()
        assertPermissionStop()
        assertEquals(0, ProjectionManagerShadow.requests)
    }

    @Test fun missingResultCodeWithDataClearsClaim() {
        approve("current")
        deliver(start("current", projectionResult(), resultCode = null))
        idle()
        assertPermissionStop()
        assertEquals(1, ProjectionManagerShadow.requests)
    }

    @Test fun cancellingPendingConsentRejectsLateResult() {
        assertTrue(HostState.changeShare { it.request("cancelled") })
        val data = projectionResult()
        assertTrue(HostState.changeShare { it.cancel("cancelled") })
        deliver(start("cancelled", data))
        idle()

        assertEquals(ShareReadiness(), HostState.share)
        assertEquals(0, ProjectionManagerShadow.requests)
        assertEquals(0, ScreenCapture.starts)
    }

    @Test fun cancellingAfterAcquisitionPreventsQueuedCaptureAndReplay() {
        approve("current")
        val intent = start("current", projectionResult())
        val endpoint = checkNotNull(ProjectionManagerShadow.endpoint)
        deliver(intent)
        assertEquals(SharePhase.APPROVED, HostState.share.phase)
        assertEquals(1, ProjectionManagerShadow.requests)

        deliver(Intent(hostAction("ACTION_STOP")))
        deliver(intent)
        idle()

        assertEquals(ShareReadiness(), HostState.share)
        assertNull(HostState.value.stoppedReason)
        assertEquals(1, endpoint.releases)
        assertEquals(1, ProjectionManagerShadow.requests)
        assertEquals(0, ScreenCapture.starts)
    }

    @Test fun activeOwnerSurvivesDuplicateStartsAndRetiredSystemCallbacksCannotStopReplacement() {
        approve("first")
        val first = start("first", projectionResult())
        val retired = checkNotNull(ProjectionManagerShadow.endpoint)
        deliver(first)
        val claimed = HostState.share
        assertEquals(SharePhase.APPROVED, claimed.phase)
        assertSame(claimed, claimed.claim("first", ProjectionConsent()))
        deliver(first)
        idle()
        val active = HostState.share
        assertEquals(SharePhase.SHARING, active.phase)
        assertTrue(HostState.value.running)
        deliver(null)
        deliver(first)
        assertSame(active, HostState.share)
        assertEquals(1, ProjectionManagerShadow.requests)
        assertEquals(1, ScreenCapture.starts)

        retired.deliverSystemStop()
        idle()
        assertEquals(ShareReadiness(), HostState.share)
        assertEquals(service.getString(R.string.share_stopped_by_system), HostState.value.stoppedReason)
        assertEquals(1, retired.releases)
        assertEquals(1, ScreenCapture.releases)
        deliver(first)
        assertEquals(1, ProjectionManagerShadow.requests)

        service = createService()
        approve("second")
        deliver(start("second", projectionResult()))
        idle()
        val replacement = HostState.share
        assertTrue(replacement.matches("second", SharePhase.SHARING))
        retired.deliverSystemStop()
        idle()
        assertSame(replacement, HostState.share)
        assertTrue(HostState.value.running)
        assertEquals(2, ScreenCapture.starts)
        assertEquals(1, ScreenCapture.releases)
    }

    private fun createService(): HostService =
        Robolectric.buildService(HostService::class.java).create().also(controllers::add).get()

    private fun idle() = shadowOf(Looper.getMainLooper()).idle()

    private fun deliver(intent: Intent?) {
        assertEquals(Service.START_NOT_STICKY, service.onStartCommand(intent, 0, ++startId))
    }

    private fun approve(token: String) {
        assertTrue(HostState.changeShare { it.request(token) })
        assertTrue(HostState.changeShare { it.approve(token) })
    }

    private fun assertPermissionStop() {
        assertEquals(ShareReadiness(), HostState.share)
        assertFalse(HostState.value.running)
        assertEquals(service.getString(R.string.share_stopped_no_permission), HostState.value.stoppedReason)
        assertEquals(0, ScreenCapture.starts)
    }
}
