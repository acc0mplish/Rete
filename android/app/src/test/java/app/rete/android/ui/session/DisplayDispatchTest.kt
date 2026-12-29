package app.rete.android.ui.session

import app.rete.android.controller.currentDisplayIndex
import org.json.JSONObject
import app.rete.android.controller.Input
import app.rete.android.controller.KeyboardDispatch
import app.rete.android.controller.KeyboardTarget
import app.rete.android.core.DisplayInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class DisplayDispatchTest {
    private val screen = DisplayInfo(0, "Desk", 800, 600, true)
    private val screens = listOf(screen, screen.copy(index = 1))
    private val down = listOf(Input.button(Input.LEFT, true), Input.touch(2, Input.DOWN, 0f, 0f))
    private val up = listOf(Input.button(Input.LEFT, false), Input.touch(2, Input.UP, 0f, 0f))

    @Test fun helloNeedsExplicitCurrentEvenWithValidPrimary() {
        val target = KeyboardTarget(initialDisplayPresent = false)
        val missing = currentDisplayIndex(JSONObject())
        target.reset(missing, screens)
        assertFalse(target.confirmed)
        assertFalse(target.accepts(target.epoch.value, down))
        target.changeDisplay(missing, screens, currentDisplayIndex(JSONObject().put("current", 0)), screens)
        assertTrue(target.confirmed)
        assertTrue(target.accepts(target.epoch.value, down))
    }

    @Test fun closeAndReopenRetiresDetachedShortcutButKeepsCurrentCleanup() {
        val target = KeyboardTarget()
        val activity = Any()
        target.resumed(activity, true)
        val old = target.epoch.value
        val queue = mutableListOf<Any>()
        val keyboard = KeyboardController(inputTarget = { target.epoch.value }) {
            KeyboardDispatch.append(queue, it, target.epoch.value)
        }
        val ime = keyboard.openIme()
        ime.commit("old")
        keyboard.chord(listOf("ControlLeft", "Tab"))
        val release = Input.key("ShiftLeft", false)
        KeyboardDispatch.append(queue, listOf(release), old)
        val detached = queue.toList()
        assertEquals(6, KeyboardDispatch.flush(detached, old).length())
        target.closeKeyboard(Any())
        assertSame(old, target.epoch.value)
        target.closeKeyboard(activity)
        keyboard.closeIme()
        val fresh = target.epoch.value
        assertNotSame(old, fresh)
        assertFalse(target.accepts(old, listOf(Input.text("late"))))
        assertTrue(target.accepts(old, listOf(release)))
        queue.clear()
        keyboard.openIme().commit("new")
        ime.commit("late")
        val batch = KeyboardDispatch.flush(detached + queue, fresh)
        assertEquals(2, batch.length())
        assertSame(release, batch.get(0))
        assertEquals("new", batch.getJSONObject(1).getString("text"))
    }

    @Test fun detachedPointerRunCannotCrossSwitchOrSameIndexReplacement() {
        for (explicit in listOf(true, false)) {
            val target = KeyboardTarget()
            val old = target.epoch.value
            val queue = mutableListOf<Any>()
            val events = down + listOf(
                Input.move(0f, 0f), Input.move(1f, 1f),
                Input.delta(1, 2), Input.delta(2, 3), Input.wheel(0, 120),
                Input.touch(2, Input.MOVE, 1f, 1f),
            ) + up + Input.releaseAll()
            KeyboardDispatch.append(queue, events, old)
            val detached = queue.toList()
            val before = KeyboardDispatch.flush(detached, old)
            assertEquals(9, before.length())
            assertSame(events[3], before.get(2))
            assertEquals(3, before.getJSONObject(3).getInt("dx"))
            if (explicit) {
                target.switch(1, screens, { true }, { true })
                assertEquals(0, KeyboardDispatch.flush(detached, target.epoch.value).length())
                target.changeDisplay(0, screens, 1, screens)
            } else {
                target.changeDisplay(0, screens, 0, listOf(screen.copy(name = "Replacement")))
            }
            val fresh = target.epoch.value
            assertEquals(0, KeyboardDispatch.flush(detached, fresh).length())
            val motion = Input.delta(7, 8)
            KeyboardDispatch.append(queue, listOf(motion), fresh)
            val batch = KeyboardDispatch.flush(queue, fresh)
            assertEquals(1, batch.length())
            assertSame(motion, batch.get(0))
        }
    }

    @Test fun delayedMouseUpAndTouchMoveCancelRequireCurrentDown() {
        val target = KeyboardTarget()
        val cancel = Input.touch(2, Input.CANCEL, 0f, 0f)
        val move = Input.touch(2, Input.MOVE, 0f, 0f)
        assertTrue(down.all(target::track))
        target.switch(1, screens, { true }, { true })
        target.changeDisplay(0, screens, 1, screens)
        assertFalse(target.track(move))
        assertFalse(target.track(cancel))
        assertTrue(up.none(target::track))
        assertTrue(down.all(target::track))
        target.invalidate()
        assertTrue(target.track(move))
        assertTrue(target.track(cancel))
        assertTrue(target.track(up.first()))
        assertTrue(up.none(target::track))
    }

    @Test fun resizePreservesQueuedAndLateReleasesButRetiresShortcut() {
        for (queued in listOf(true, false)) {
            val target = KeyboardTarget()
            val old = target.epoch.value
            val queue = mutableListOf<Any>()
            val releases = listOf(Input.key("KeyD", false), Input.button(Input.LEFT, false))
            assertTrue(target.track(Input.key("KeyD", true)))
            assertTrue(target.track(Input.button(Input.LEFT, true)))
            fun release() {
                assertTrue(releases.all(target::track))
                KeyboardDispatch.append(queue, releases, target.epoch.value)
            }
            if (queued) release()
            KeyboardDispatch.append(queue, Input.chord(listOf("AltLeft", "Tab")), old)
            target.changeDisplay(0, screens, 0, listOf(screen.copy(width = 1024, height = 768)))
            assertTrue(target.accepts(old, listOf(releases.first())))
            if (!queued) release()
            val delivered = KeyboardDispatch.flush(queue, target.epoch.value)
            assertEquals(2, delivered.length())
            releases.forEachIndexed { index, event -> assertSame(event, delivered.get(index)) }
            assertTrue(releases.none(target::track))
        }
    }

    @Test fun removedRequestRecoversOnlyWithListedCurrentAndFreshInput() {
        val target = KeyboardTarget()
        val old = target.epoch.value
        val remaining = listOf(screen)
        val late = Input.key("Tab", false)
        assertTrue(target.track(Input.key("Tab", true)))
        target.switch(1, screens, { true }, { true })
        target.changeDisplay(0, screens, 0, screens)
        assertFalse(target.confirmed)
        target.changeDisplay(0, screens, 0, remaining)
        assertTrue(target.confirmed)
        val fresh = target.epoch.value
        assertFalse(target.accepts(old, listOf(late)))
        assertFalse(target.track(late))
        for (list in listOf(remaining, screens + screens, remaining + screen.copy(index = 1, width = 0))) {
            target.switch(1, list, { error("unexpected release") }, { error("unexpected request") })
        }
        assertSame(fresh, target.epoch.value)
        assertTrue(target.accepts(fresh, listOf(Input.text("new"))))
    }

    @Test fun absentCurrentAndViewOnlyRetireChordsUntilFreshTarget() {
        val target = KeyboardTarget()
        val chord = Input.chord(listOf("AltLeft", "Tab"))
        target.reset()
        assertFalse(target.accepts(target.epoch.value, chord))
        target.reset(0, screens)
        for (missing in listOf(emptyList(), screens.drop(1), screens + screen)) {
            val old = target.epoch.value
            assertTrue(target.accepts(old, chord))
            target.changeDisplay(0, screens, 0, missing)
            assertFalse(target.confirmed)
            assertFalse(target.accepts(target.epoch.value, chord))
            target.invalidate()
            assertFalse(target.confirmed)
            target.changeDisplay(0, missing, 0, screens)
            assertFalse(target.accepts(old, chord))
            assertTrue(target.accepts(target.epoch.value, chord))
        }
        val old = target.epoch.value
        assertTrue(target.track(Input.key("Tab", true)))
        assertTrue(down.all(target::track))
        target.retireInput()
        assertFalse(target.accepts(old, chord))
        assertTrue(up.none(target::track))
        assertFalse(target.track(Input.key("Tab", false)))
        assertTrue(target.accepts(target.epoch.value, chord))
    }

    @Test fun failedReleaseKeepsKnownMouseAndTouchCleanup() {
        val target = KeyboardTarget()
        val old = target.epoch.value
        assertTrue(down.all(target::track))
        target.switch(1, screens, { false }, { error("must not switch") })
        assertTrue(up.all(target::track))
        val queue = mutableListOf<Any>()
        KeyboardDispatch.append(queue, up, old)
        assertEquals(2, KeyboardDispatch.flush(queue, target.epoch.value).length())
    }
}
