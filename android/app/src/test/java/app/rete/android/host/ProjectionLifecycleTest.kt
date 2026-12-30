package app.rete.android.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class ProjectionLifecycleTest {
    private enum class Point { FOREGROUND, ACQUIRE, REGISTER, ENQUEUE, PROMOTE, CAPTURE }
    private class Projection {
        var stops = 0
        var onStop: (() -> Unit)? = null
    }

    private class Fixture {
        var readiness = ShareReadiness()
        var hook: (Point) -> Unit = {}
        var acceptQueue = true
        val queue = ArrayDeque<() -> Unit>()
        val steps = mutableListOf<Point>()
        val stops = mutableListOf<ProjectionLifecycle.Stop>()
        var foreground = false
        var finishes = 0
        val lifecycle = ProjectionLifecycle<Projection>(
            claim = { token, owner -> change { it.claim(token, owner) } },
            owns = { readiness.owns(it) },
            promote = { owner -> change { it.start(owner) }.also { step(Point.PROMOTE) } },
            register = { projection, callback ->
                projection.onStop = callback
                step(Point.REGISTER)
            },
            enqueue = {
                step(Point.ENQUEUE)
                if (acceptQueue) queue.addLast(it)
                acceptQueue
            },
            release = {
                it.stops++
                it.onStop?.invoke()
            },
            capture = { _, _ -> step(Point.CAPTURE) },
            cleanup = { owner, cause ->
                stops += cause
                change { it.stop(owner) }
            },
            finish = {
                foreground = false
                finishes++
            },
        )

        private fun change(transition: (ShareReadiness) -> ShareReadiness): Boolean {
            val next = transition(readiness)
            if (next == readiness) return false
            readiness = next
            return true
        }
        private fun step(point: Point) {
            steps += point
            hook(point)
        }

        fun approve(token: String) {
            readiness = readiness.request(token).approve(token)
        }
        fun start(token: String, projection: Projection?) = lifecycle.start(
            token,
            foreground = { foreground = true; step(Point.FOREGROUND) },
            acquire = { step(Point.ACQUIRE); projection },
        )
        fun drain() {
            while (queue.isNotEmpty()) queue.removeFirst()()
        }
    }
    @Test
    fun approvalConsumedOnceAndCaptureWaitsForRegistrationAndQueue() {
        val f = Fixture()
        val projection = Projection()
        assertFalse(f.start("first", projection))
        f.approve("first")
        assertTrue(f.start("first", projection))
        assertFalse(f.start("first", Projection()))
        assertEquals(listOf(Point.FOREGROUND, Point.ACQUIRE, Point.REGISTER, Point.ENQUEUE), f.steps)
        f.drain()
        assertEquals(Point.entries.toList(), f.steps)
        assertTrue(f.readiness.matches("first", SharePhase.SHARING))
        assertTrue(f.lifecycle.stop())
        assertFalse(f.start("first", projection))
    }
    @Test
    fun serviceStopAndDestructionAtEveryBoundary() {
        for (destroy in listOf(false, true)) {
            for (point in Point.entries) {
                val f = Fixture()
                val projection = Projection()
                f.approve("first")
                f.hook = {
                    if (it == point) {
                        if (destroy) f.lifecycle.destroy() else assertTrue(f.lifecycle.stop())
                    }
                }
                assertTrue(f.start("first", projection))
                f.drain()
                assertEquals(Point.entries.take(point.ordinal + 1), f.steps)
                assertEquals(if (point == Point.FOREGROUND) 0 else 1, projection.stops)
                assertEquals(listOf(ProjectionLifecycle.Stop.CANCELLED), f.stops)
                assertEquals(1, f.finishes)
                assertFalse(f.foreground)
                assertFalse(f.lifecycle.active)
                assertNull(f.lifecycle.projection)
                assertFalse(f.start("first", Projection()))
                if (destroy) {
                    f.approve("second")
                    assertFalse(f.start("second", Projection()))
                }
            }
        }
    }
    @Test
    fun projectionReturnedAfterSupersessionIsReleasedWithoutTouchingReplacement() {
        for (stopService in listOf(false, true)) {
            val f = Fixture()
            val old = Projection()
            val replacement = Projection()
            f.approve("first")
            f.hook = {
                if (it == Point.ACQUIRE) {
                    f.hook = {}
                    if (stopService) f.lifecycle.stop() else f.readiness = f.readiness.stop("first")
                    f.approve("second")
                    if (stopService) assertTrue(f.start("second", replacement))
                }
            }
            assertTrue(f.start("first", old))
            assertEquals(1, old.stops)
            if (!stopService) {
                assertTrue(f.readiness.matches("second", SharePhase.APPROVED))
                assertTrue(f.start("second", replacement))
            }
            f.drain()
            assertTrue(f.readiness.matches("second", SharePhase.SHARING))
            assertSame(replacement, f.lifecycle.projection)
            assertEquals(1, f.finishes)
            assertTrue(f.foreground)
        }
    }
    @Test
    fun synchronousAndQueuedSystemStopBothBlockCaptureAndStaleCallbacksAreIgnored() {
        for (queued in listOf(false, true)) {
            val f = Fixture()
            val old = Projection()
            f.approve("first")
            f.hook = {
                if (it == Point.REGISTER) {
                    val callback = checkNotNull(old.onStop)
                    if (queued) f.queue.addLast(callback) else callback()
                }
            }
            assertTrue(f.start("first", old))
            if (queued) f.queue.removeFirst()()
            assertEquals(listOf(ProjectionLifecycle.Stop.SYSTEM), f.stops)
            assertEquals(1, old.stops)
            f.hook = {}
            val replacement = Projection()
            val lateStop = checkNotNull(old.onStop)
            f.approve("second")
            lateStop()
            assertTrue(f.start("second", replacement))
            lateStop()
            f.drain()
            lateStop()
            assertTrue(f.readiness.matches("second", SharePhase.SHARING))
            assertEquals(1, f.steps.count { it == Point.CAPTURE })
            assertEquals(1, f.finishes)
        }
    }

    @Test
    fun failedStartupAlwaysFinishesWithoutCapture() {
        for (failure in listOf(Point.FOREGROUND, Point.ACQUIRE, Point.REGISTER, Point.ENQUEUE)) {
            val f = Fixture()
            val projection = Projection()
            f.approve("first")
            f.acceptQueue = failure != Point.ENQUEUE
            f.hook = {
                if (it == failure && it in listOf(Point.FOREGROUND, Point.REGISTER)) error("synthetic failure")
            }
            assertTrue(f.start("first", projection.takeUnless { failure == Point.ACQUIRE }))
            f.drain()
            assertEquals(Point.entries.take(failure.ordinal + 1), f.steps)
            assertEquals(listOf(ProjectionLifecycle.Stop.PERMISSION), f.stops)
            assertEquals(if (failure.ordinal < Point.REGISTER.ordinal) 0 else 1, projection.stops)
            assertEquals(1, f.finishes)
            assertFalse(f.foreground)
        }
    }
}
