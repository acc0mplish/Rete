package app.rete.android.ui.session

import app.rete.android.controller.KeyboardDispatch
import app.rete.android.controller.KeyboardTarget
import app.rete.android.controller.beginConnection
import app.rete.android.core.DisplayInfo
import app.rete.android.controller.Input
import app.rete.android.controller.allowedWithoutKeyboard
import app.rete.android.core.Notice
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class KeyboardPermissionTest {
    @Test fun reconnectWithoutNoticeNeedsFreshHelloAndFreshInput() {
        val target = KeyboardTarget()
        val old = target.epoch.value
        val queue = mutableListOf<Any>()
        val chord = Input.chord(listOf("Tab"))
        KeyboardDispatch.append(queue, chord + Input.releaseAll(), old)
        val denied = mapOf("permissions" to Notice("missingPermissions", input = true))
        assertFalse(shortcutInputAllowed(denied))
        val notices = target.beginConnection(denied)
        assertFalse(target.confirmed)
        assertTrue(shortcutInputAllowed(notices))
        target.reset(0, listOf(DisplayInfo(0, "Desk", 800, 600, true)))
        assertFalse(target.accepts(old, chord))
        assertTrue(target.accepts(target.epoch.value, chord))
        assertEquals(0, KeyboardDispatch.flush(queue, target.epoch.value).length())
    }

    @Test fun detachedPressCannotSurvivePermissionLossOrRestoration() {
        val target = KeyboardTarget()
        val queue = mutableListOf<Any>()
        val down = listOf(Input.button(Input.LEFT, true), Input.touch(1, Input.DOWN, 0f, 0f))
        val cleanup = listOf(Input.button(Input.LEFT, false), Input.touch(1, Input.CANCEL, 0f, 0f))
        assertTrue(down.none(::allowedWithoutKeyboard))
        assertTrue(cleanup.all(::allowedWithoutKeyboard))
        KeyboardDispatch.append(queue, down + cleanup, target.epoch.value)
        for (allowed in listOf(false, true)) {
            target.invalidate()
            val batch = KeyboardDispatch.flush(queue, target.epoch.value, allowed)
            assertEquals(2, batch.length())
            cleanup.forEachIndexed { i, event -> assertEquals(event, batch.get(i)) }
        }
    }

    @Test fun revokedImeCannotCommitWithHeldCtrlOrInheritRestoredAccess() {
        var notices = emptyMap<String, Notice>()
        var generation = Any()
        val sent = mutableListOf<JSONObject>()
        val keyboard = KeyboardController(inputTarget = {
            generation.takeIf { shortcutInputAllowed(notices) }
        }) { events -> events.forEach { sent.add(it as JSONObject) } }
        val old = keyboard.openIme()
        keyboard.keyDown("ControlLeft")
        keyboard.toggle(KeyboardController.Mod.ALT)
        keyboard.composing = "pending"
        notices = mapOf("permissions" to Notice("missingPermissions", input = true))
        old.commit("v")
        keyboard.text("v")
        keyboard.keyDown("KeyV")
        keyboard.refreshInput()
        keyboard.keyUp("ControlLeft")
        assertEquals(2, sent.size)
        assertTrue(sent.first().getBoolean("down"))
        assertEquals("ControlLeft", sent.last().getString("code"))
        assertFalse(sent.last().getBoolean("down"))
        assertTrue(keyboard.mods.isEmpty())
        assertEquals("", keyboard.composing)

        val denied = keyboard.openIme()
        generation = Any()
        notices = mapOf("permissions" to Notice("missingPermissions", screen = true))
        old.commit("old")
        denied.commit("denied")
        val fresh = keyboard.openIme()
        fresh.commit("current")
        assertEquals(3, sent.size)
        assertEquals("current", sent.last().getString("text"))
    }

    @Test fun rapidRevokeAndRestoreRetiresImeEvenIfObserverSkippedDenial() {
        var generation = Any()
        val sent = mutableListOf<Any>()
        val keyboard = KeyboardController(inputTarget = { generation }) { sent.addAll(it) }
        val old = keyboard.openIme()
        generation = Any()
        old.commit("stale")
        val replaced = keyboard.openIme()
        val current = keyboard.openIme()
        replaced.commit("replaced")
        current.commit("ok")
        assertEquals("ok", (sent.single() as JSONObject).getString("text"))
    }

    @Test fun validImeChordDoesNotReleasePhysicalCtrl() {
        val keys = mutableListOf<String>()
        val keyboard = KeyboardController { events ->
            for (event in events) {
                val key = event as JSONObject
                keys.add(key.getString("code") + if (key.getBoolean("down")) "+" else "-")
            }
        }
        val ime = keyboard.openIme()
        keyboard.keyDown("ControlLeft")
        keyboard.toggle(KeyboardController.Mod.CTRL)
        ime.commit("c")
        assertEquals(listOf("ControlLeft+", "KeyC+", "KeyC-"), keys)
        keyboard.keyUp("ControlLeft")
        assertEquals("ControlLeft-", keys.last())
    }

    @Test fun permissionFilterAllowsExplicitReleasesAndUnrelatedPointerEvents() {
        assertFalse(allowedWithoutKeyboard(Input.text("v")))
        assertFalse(allowedWithoutKeyboard(Input.key("ControlLeft", true)))
        assertFalse(allowedWithoutKeyboard(JSONObject().put("type", "key")))
        assertTrue(allowedWithoutKeyboard(Input.key("ControlLeft", false)))
        assertTrue(allowedWithoutKeyboard(Input.releaseAll()))
        assertTrue(allowedWithoutKeyboard(Input.move(0f, 0f)))
    }
}
