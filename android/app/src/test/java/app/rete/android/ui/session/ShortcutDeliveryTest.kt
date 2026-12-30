package app.rete.android.ui.session

import app.rete.android.controller.KeyboardDispatch
import app.rete.android.controller.KeyboardTarget
import app.rete.android.controller.allowedWithoutKeyboard
import app.rete.android.core.DisplayInfo
import app.rete.android.core.Notice
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ShortcutDeliveryTest {
    @Test
    fun displaySwitchDropsOldComboAndReleaseAndDeliversFreshComboOnce() {
        val input = ShortcutDeliveryFixture()
        val second = input.screen.copy(index = 1, name = "Projector")
        val displays = listOf(input.screen, second)
        val old = input.surface()
        val click = { input.keyboard.chord(listOf("ControlLeft", "AltLeft", "KeyC")) }

        input.keyboard.keyDown("ShiftLeft")
        assertEquals(listOf("ShiftLeft+"), input.drain())
        assertTrue(old.run(click))
        input.keyboard.keyUp("ShiftLeft")

        input.target.switch(1, displays, release = { true }, select = { true })
        assertFalse(old.run(click))
        input.target.changeDisplay(0, displays, 1, displays)
        input.keyboard.refreshInput()
        assertFalse(old.run(click))
        assertEquals(emptyList<String>(), input.drain())

        assertTrue(input.surface().run(click))
        assertEquals(
            listOf("ControlLeft+", "AltLeft+", "KeyC+", "KeyC-", "AltLeft-", "ControlLeft-"),
            input.drain(),
        )
    }

    @Test
    fun permissionNoticeDropsQueuedComboButKeepsReleaseOnSameDisplay() {
        val input = ShortcutDeliveryFixture()
        val old = input.surface()
        val click = { input.keyboard.chord(listOf("AltLeft", "Tab")) }
        input.keyboard.keyDown("ControlLeft")
        assertEquals(listOf("ControlLeft+"), input.drain())
        assertTrue(old.run(click))

        input.notices = mapOf("permissions" to Notice("missingPermissions", input = true))
        assertFalse(old.run(click))
        input.target.invalidate()
        input.keyboard.refreshInput()
        input.keyboard.keyUp("ControlLeft")
        assertEquals(listOf("ControlLeft-"), input.drain())
    }
}

internal class ShortcutDeliveryFixture {
    val screen = DisplayInfo(0, "Desk", 800, 600, true)
    val owner = Any()
    val target = KeyboardTarget().apply {
        reset(0, listOf(screen))
        resumed(owner, true)
    }
    var notices = emptyMap<String, Notice>()
    private val pending = mutableListOf<Any>()
    val keyboard: KeyboardController = KeyboardController(inputTarget = ::generation, send = ::enqueue)

    private fun generation(): KeyboardTarget.Epoch? =
        target.epoch.value.takeIf { target.confirmed && target.current(owner) && shortcutInputAllowed(notices) }

    fun surface(): ShortcutReadiness {
        val expected = generation()
        return ShortcutReadiness(
            current = { expected != null && generation() === expected },
            cleanup = keyboard::clearShortcutModifiers,
        )
    }

    private fun enqueue(events: List<Any>) {
        if (!target.accepts(keyboard.generation, events)) return
        val available = generation() != null
        val tracked = events.filter { (available || allowedWithoutKeyboard(it)) && target.track(it) }
        KeyboardDispatch.append(pending, tracked, target.epoch.value)
    }

    fun drain(): List<String> {
        val batch = KeyboardDispatch.flush(pending, target.epoch.value, generation() != null)
        pending.clear()
        return List(batch.length()) { index ->
            val key = batch.getJSONObject(index)
            assertEquals("key", key.getString("type"))
            key.getString("code") + if (key.getBoolean("down")) "+" else "-"
        }
    }
}
