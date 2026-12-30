package app.rete.android.ui.session

import app.rete.android.ui.session.KeyboardController.Mod
import app.rete.android.ui.session.KeyboardController.Sticky
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ShortcutRotationTest {
    @Test
    fun rotatedDisplayAndClosedPanelRetireTheirShortcutCallbacks() {
        val input = ShortcutDeliveryFixture()
        val keyboard = input.keyboard
        val portrait = input.surface()
        val chord = { keyboard.chord(listOf("AltLeft", "Tab")) }
        assertTrue(portrait.run(chord))

        val rotated = input.screen.copy(width = input.screen.height, height = input.screen.width)
        input.target.changeDisplay(0, listOf(input.screen), 0, listOf(rotated))
        assertFalse(portrait.run(chord))
        portrait.close()
        input.keyboard.refreshInput()

        val panel = input.surface()
        assertTrue(panel.run { keyboard.toggle(Mod.CTRL) })
        assertEquals(Sticky.ONCE, keyboard.state(Mod.CTRL))
        panel.close()
        assertEquals(Sticky.OFF, keyboard.state(Mod.CTRL))
        assertFalse(panel.run(chord))
        assertTrue(input.surface().run { keyboard.pressShortcut("Tab") })
        assertEquals(listOf("Tab+", "Tab-"), input.drain())
    }

    @Test
    fun cancelReleasesPhysicalKeysAndStopDropsQueuedStickyChord() {
        val input = ShortcutDeliveryFixture()
        val keyboard = input.keyboard
        val active = input.surface()
        keyboard.keyDown("ShiftLeft")
        keyboard.keyDown("KeyA")
        assertEquals(listOf("ShiftLeft+", "KeyA+"), input.drain())
        assertTrue(active.run {
            keyboard.toggle(Mod.ALT)
            keyboard.toggle(Mod.ALT)
            keyboard.pressShortcut("Tab")
        })
        assertEquals(Sticky.LOCK, keyboard.state(Mod.ALT))

        // Exercise the keyboard calls from the pause, cancel and stop sequence.
        input.target.resumed(input.owner, false)
        keyboard.closeIme()
        keyboard.releaseKeys()
        keyboard.refreshInput()
        active.close()
        input.target.changeBackground(true)
        keyboard.keyUp("KeyA")
        keyboard.keyUp("ShiftLeft")
        assertEquals(listOf("KeyA-", "ShiftLeft-"), input.drain())

        input.target.changeBackground(false)
        input.target.resumed(input.owner, true)
        keyboard.refreshInput()
        assertFalse(active.run { keyboard.pressShortcut("Tab") })
        assertEquals(Sticky.OFF, keyboard.state(Mod.ALT))
        assertTrue(input.surface().run { keyboard.pressShortcut("Tab") })
        assertEquals(listOf("Tab+", "Tab-"), input.drain())
    }
}
