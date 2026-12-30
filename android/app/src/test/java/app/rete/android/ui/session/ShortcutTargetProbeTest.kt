package app.rete.android.ui.session

import app.rete.android.controller.currentDisplayIndex
import app.rete.android.core.Notice
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class ShortcutTargetProbeTest {
    private enum class InputMode { TRACKPAD, TOUCH, MULTITOUCH }

    @Test
    fun deliversOneShortcutToConfirmedDisplayAfterRetiringOldCallbacks() {
        val input = ShortcutDeliveryFixture()
        val target = input.target
        val second = input.screen.copy(index = 1)
        val displays = listOf(input.screen, second)
        val click = { input.keyboard.chord(listOf("AltLeft", "KeyA")) }
        val retired = mutableListOf<ShortcutReadiness>()

        fun queueShortcut(): ShortcutReadiness = input.surface().also {
            assertTrue(it.run(click))
            retired.add(it)
        }

        fun assertRetired() {
            retired.forEach { assertFalse(it.run(click)) }
            assertEquals(emptyList<String>(), input.drain())
        }

        queueShortcut()
        target.switch(second.index, displays, release = { true }, select = { true })
        target.changeDisplay(input.screen.index, displays, input.screen.index, displays)
        assertFalse(target.confirmed)
        assertRetired()

        // Match RemoteSession: parse the display acknowledgement, then confirm it on KeyboardTarget.
        val activeDisplay = currentDisplayIndex(JSONObject().put("current", second.index))
        target.changeDisplay(input.screen.index, displays, activeDisplay, displays)
        assertTrue(target.confirmed)
        input.keyboard.refreshInput()
        assertRetired()

        queueShortcut()
        val rotated = second.copy(width = second.height, height = second.width)
        val rotatedDisplays = listOf(input.screen, rotated)
        target.changeDisplay(activeDisplay, displays, activeDisplay, rotatedDisplays)
        input.keyboard.refreshInput()
        assertRetired()

        queueShortcut()
        val scaledDisplays = listOf(input.screen, rotated.copy(width = 1200, height = 1600))
        target.changeDisplay(activeDisplay, rotatedDisplays, activeDisplay, scaledDisplays)
        input.keyboard.refreshInput()
        assertRetired()

        queueShortcut()
        target.changeBackground(true)
        input.keyboard.refreshInput()
        assertRetired()
        target.changeBackground(false)
        input.keyboard.refreshInput()
        assertRetired()

        val closed = queueShortcut()
        closed.close()
        target.closeKeyboard(input.owner)
        input.keyboard.refreshInput()
        val reopened = input.surface()
        assertRetired()

        retired.add(reopened)
        assertTrue(reopened.run(click))
        input.notices = mapOf("permissions" to Notice("missingPermissions", input = true))
        assertRetired()
        target.invalidate()
        input.keyboard.refreshInput()
        assertRetired()
        input.notices = emptyMap()
        input.keyboard.refreshInput()
        assertRetired()

        fun changeMode(previous: InputMode, next: InputMode, releaseBeforeChange: Boolean) {
            val epoch = target.epoch.value
            input.keyboard.keyDown("ShiftLeft")
            assertEquals(listOf("ShiftLeft+"), input.drain())
            val old = queueShortcut()
            if (releaseBeforeChange) input.keyboard.keyUp("ShiftLeft")

            assertTrue(target.changeInputMode(previous, next))
            assertSame(epoch.target, target.epoch.value.target)
            assertFalse(old.run(click))
            input.keyboard.refreshInput()
            assertEquals(listOf("ShiftLeft-"), input.drain())
            assertRetired()
        }

        changeMode(InputMode.TRACKPAD, InputMode.TOUCH, releaseBeforeChange = true)
        changeMode(InputMode.TOUCH, InputMode.TRACKPAD, releaseBeforeChange = false)
        changeMode(InputMode.TRACKPAD, InputMode.TOUCH, releaseBeforeChange = false)
        changeMode(InputMode.TOUCH, InputMode.MULTITOUCH, releaseBeforeChange = false)

        val epoch = target.epoch.value
        val unchanged = input.surface()
        val press = { input.keyboard.press("Escape") }
        assertTrue(unchanged.run(press))
        assertFalse(target.changeInputMode(InputMode.MULTITOUCH, InputMode.MULTITOUCH))
        input.keyboard.refreshInput()
        assertSame(epoch, target.epoch.value)
        assertTrue(unchanged.run(press))
        assertEquals(listOf("Escape+", "Escape-", "Escape+", "Escape-"), input.drain())

        assertTrue(target.confirmed)
        assertTrue(target.current(input.owner))
        assertSame(target.epoch.value, input.keyboard.generation)
        assertEquals(1, activeDisplay)
        assertTrue(input.surface().run(click))
        val emitted = input.drain()
        assertEquals(listOf("AltLeft+", "KeyA+", "KeyA-", "AltLeft-"), emitted)
        assertRetired()

        println("RETE_MOBILE_SHORTCUT_V1 android $activeDisplay ${emitted.joinToString(" ")}")
    }
}
