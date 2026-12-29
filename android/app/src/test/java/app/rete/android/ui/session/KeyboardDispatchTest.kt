package app.rete.android.ui.session

import app.rete.android.controller.Input
import app.rete.android.controller.KeyboardDispatch
import app.rete.android.controller.KeyboardTarget
import app.rete.android.controller.allowedWithoutKeyboard
import app.rete.android.core.DisplayInfo
import app.rete.android.core.SystemAction
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class KeyboardDispatchTest {
    @Test fun heldMainKeyNeverSendsAnIsolatedModifier() {
        for ((modifier, main) in listOf("MetaLeft" to "KeyD", "AltLeft" to "Tab")) {
            val sent = mutableListOf<Any>()
            val keyboard = KeyboardController { sent.addAll(it) }
            keyboard.keyDown(main)
            keyboard.chord(listOf(modifier, main))
            keyboard.keyUp(main)
            assertEquals(listOf(main, main), sent.map { (it as JSONObject).getString("code") })
            assertEquals(listOf(true, false), sent.map { (it as JSONObject).getBoolean("down") })
            keyboard.chord(listOf(modifier, main))
            assertEquals(6, sent.size)
        }
    }

    @Test fun queuedShortcutCannotSurviveBackgroundOrPauseBeforeFlush() {
        for (background in listOf(true, false)) {
            val target = KeyboardTarget()
            val activity = Any()
            target.resumed(activity, true)
            val original = target.epoch.value
            val queue = mutableListOf<Any>()
            val keyboard = KeyboardController(inputTarget = {
                target.epoch.value.takeIf { target.current(activity) }
            }) { KeyboardDispatch.append(queue, it, target.epoch.value) }
            keyboard.chord(listOf("ControlLeft", "KeyV"))
            assertEquals(4, KeyboardDispatch.flush(queue, original).length())
            if (background) target.changeBackground(true) else target.resumed(activity, false)
            assertFalse(target.foreground())
            assertNotSame(original, target.epoch.value)
            val up = Input.key("ShiftLeft", false)
            val pointer = Input.button(Input.LEFT, false)
            KeyboardDispatch.append(queue, listOf(up, pointer), target.epoch.value)
            if (background) target.changeBackground(false) else target.resumed(activity, true)
            assertTrue(target.current(activity))
            keyboard.pressShortcut("Tab")
            keyboard.refreshInput()
            keyboard.pressShortcut("Enter")
            val batch = KeyboardDispatch.flush(queue, target.epoch.value)
            assertEquals(4, batch.length())
            assertSame(up, batch.get(0))
            assertSame(pointer, batch.get(1))
            assertEquals("Enter", batch.getJSONObject(2).getString("code"))
            assertTrue(batch.getJSONObject(2).getBoolean("down"))
            assertFalse(batch.getJSONObject(3).getBoolean("down"))
        }
    }

    @Test fun sameIndexReplacementRetiresHiddenControllerAndPendingChord() {
        val target = KeyboardTarget()
        val activity = Any()
        target.resumed(activity, true)
        val screen = DisplayInfo(0, "Desk", 1920, 1080, true)
        val original = target.epoch.value
        val queue = mutableListOf<Any>()
        val keyboard = KeyboardController(inputTarget = {
            target.epoch.value.takeIf { target.current(activity) }
        }) { KeyboardDispatch.append(queue, it, target.epoch.value) }
        assertFalse(keyboard.hasIme)
        target.changeDisplay(0, listOf(screen), 0, listOf(screen.copy()))
        assertSame(original, target.epoch.value)
        keyboard.chord(listOf("AltLeft", "Tab"))
        assertEquals(4, KeyboardDispatch.flush(queue, original).length())
        target.changeDisplay(0, listOf(screen), 0, listOf(screen.copy(name = "Projector")))
        assertNotSame(original, target.epoch.value)
        keyboard.pressShortcut("Escape")
        assertEquals(0, KeyboardDispatch.flush(queue, target.epoch.value).length())
        keyboard.refreshInput()
        keyboard.text("fresh")
        val batch = KeyboardDispatch.flush(queue, target.epoch.value)
        assertEquals(1, batch.length())
        assertEquals("fresh", batch.getJSONObject(0).getString("text"))
    }

    @Test fun detachedBatchCannotInheritRestoredPermission() {
        val target = KeyboardTarget()
        val original = target.epoch.value
        val queue = mutableListOf<Any>()
        val release = Input.key("ControlLeft", false)
        val pointer = Input.move(0.1f, 0.2f)
        val lock = Input.system(SystemAction.LOCK_SCREEN)
        assertFalse(allowedWithoutKeyboard(lock))
        KeyboardDispatch.append(queue, listOf(Input.text("old"), pointer, lock), original)
        KeyboardDispatch.append(queue, Input.chord(listOf("AltLeft", "Tab")), original)
        KeyboardDispatch.append(queue, listOf(release), original)
        val detached = queue.toList()
        assertSame(lock, KeyboardDispatch.flush(detached, original).get(2))
        target.invalidate()
        assertTrue(target.accepts(original, listOf(release)))
        assertFalse(target.accepts(original, listOf(lock)))
        for (batch in listOf(KeyboardDispatch.flush(detached, original, false),
            KeyboardDispatch.flush(detached, target.epoch.value))) {
            assertEquals(2, batch.length())
            assertSame(pointer, batch.get(0))
            assertSame(release, batch.get(1))
        }
    }

    @Test fun switchReleasesBeforeSelectAndWaitsForListedTarget() {
        val target = KeyboardTarget()
        val old = target.epoch.value
        val screen = DisplayInfo(0, "Desk", 800, 600, true)
        val screens = listOf(screen, screen.copy(index = 1))
        val up = Input.key("KeyA", false)
        val lock = Input.system(SystemAction.LOCK_SCREEN)
        val queue = mutableListOf<Any>()
        assertTrue(target.track(Input.key("KeyA", true)))
        KeyboardDispatch.append(queue, listOf(up, lock, Input.releaseAll()), old)
        val calls = mutableListOf<String>()
        target.switch(1, screens, release = {
            assertFalse(target.confirmed)
            assertNotSame(old, target.epoch.value)
            calls.add("release")
        }, select = { calls.add("select") })
        assertEquals(listOf("release", "select"), calls)
        val pending = target.epoch.value
        assertFalse(target.accepts(pending, listOf(lock)))
        assertEquals(0, KeyboardDispatch.flush(queue, pending).length())
        target.changeDisplay(0, screens, 0, screens)
        assertFalse(target.confirmed)
        target.changeDisplay(0, screens, 1, emptyList())
        assertFalse(target.confirmed)
        target.changeDisplay(1, emptyList(), 1, screens)
        assertTrue(target.confirmed)
        val fresh = target.epoch.value
        assertNotSame(pending, fresh)
        assertFalse(target.accepts(old, listOf(up)))
        assertFalse(target.track(up))
        assertTrue(target.accepts(fresh, listOf(lock)))
        KeyboardDispatch.append(queue, Input.chord(listOf("KeyA")), fresh)
        KeyboardDispatch.append(queue, listOf(Input.text("current")), fresh)
        val batch = KeyboardDispatch.flush(queue, fresh)
        assertEquals(3, batch.length())
        assertTrue(batch.getJSONObject(0).getBoolean("down"))
        assertFalse(batch.getJSONObject(1).getBoolean("down"))
        assertEquals("current", batch.getJSONObject(2).getString("text"))
    }

    @Test fun failedReleasePreventsSwitchAndPreservesCleanup() {
        val target = KeyboardTarget()
        val original = target.epoch.value
        target.track(Input.key("ShiftLeft", true))
        val screens = listOf(DisplayInfo(1, "Desk", 800, 600, true))
        target.switch(1, screens, release = { false }, select = { error("unsafe switch") })
        val up = Input.key("ShiftLeft", false)
        assertTrue(target.accepts(original, listOf(up)))
        assertTrue(target.track(up))
    }

    @Test fun hiddenOrReplacedEditorCannotReviveBeforeRefresh() {
        var active = true
        val sent = mutableListOf<Any>()
        val keyboard = KeyboardController { sent.addAll(it) }
        val hidden = keyboard.openIme { active }
        keyboard.composing = "pending"
        active = false
        hidden.commit("hidden")
        assertEquals("", keyboard.composing)
        active = true
        hidden.commit("restored")
        val panel = keyboard.openIme { active }
        keyboard.closeIme()
        panel.commit("panel")
        val fresh = keyboard.openIme { active }
        hidden.commit("late")
        panel.commit("late")
        fresh.commit("current")
        assertEquals("current", (sent.single() as JSONObject).getString("text"))
    }
}
