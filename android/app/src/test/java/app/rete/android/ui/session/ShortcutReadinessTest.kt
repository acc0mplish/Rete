package app.rete.android.ui.session

import app.rete.android.core.Notice
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ShortcutReadinessTest {
    @Test fun liveCallbackChecksInputNoticeBeforeRecomposition() {
        var notices = emptyMap<String, Notice>()
        val events = mutableListOf<String>()
        val callback = ShortcutReadiness({ shortcutInputAllowed(notices) }) { events += "release" }
        assertTrue(callback.run { events += "press" })
        notices = mapOf("permissions" to Notice("missingPermissions", input = true))
        assertFalse(callback.run { events += "chord" })
        callback.close()
        notices = mapOf("permissions" to Notice("missingPermissions", screen = true))
        assertFalse(callback.run { events += "stale" })
        val restored = ShortcutReadiness({ shortcutInputAllowed(notices) })
        assertTrue(restored.run { events += "restored" })
        assertEquals(listOf("press", "release", "restored"), events)
    }

    @Test fun dispatchRechecksSessionTargetAndInputAccess() {
        val original = Any()
        var session = original
        var display = 1
        var live = true
        var viewOnly = false
        var foreground = true
        var visible = true
        var sends = 0
        val click = ShortcutReadiness({
            session === original && display == 1 && live && !viewOnly && foreground && visible
        })
        val send = { sends++; Unit }

        assertTrue(click.run(send))
        display = 2
        assertFalse(click.run(send))
        display = 1
        session = Any()
        assertFalse(click.run(send))
        session = original
        viewOnly = true
        assertFalse(click.run(send))
        viewOnly = false
        live = false
        assertFalse(click.run(send))
        live = true
        foreground = false
        assertFalse(click.run(send))
        foreground = true
        visible = false
        assertFalse(click.run(send))
        assertEquals(1, sends)
    }

    @Test fun closedCallbackCannotSendAfterReplacementAndCleanupRunsOnce() {
        val events = mutableListOf<String>()
        val old = ShortcutReadiness({ true }) { events += "clear original" }
        assertTrue(old.run { events += "send original" })
        old.close()
        old.close()

        val replacement = ShortcutReadiness({ true })
        assertFalse(old.run { events += "stale send" })
        assertTrue(replacement.run { events += "send replacement" })
        assertEquals(listOf("send original", "clear original", "send replacement"), events)
    }

    @Test fun chordKeepsOrderAndLeavesAlreadyHeldKeysToTheirOwner() {
        val held = listOf("ControlLeft")
        val requested = listOf("ControlLeft", "AltLeft", "KeyC", "AltLeft")
        assertEquals(listOf("AltLeft", "KeyC"), shortcutCodes(requested, held))
        assertEquals(emptyList<String>(), shortcutCodes(held, held))
        assertEquals(listOf("ControlLeft"), held)
    }
}
