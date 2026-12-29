package app.rete.android.ui.session

import app.rete.android.core.Notice

internal fun shortcutInputAllowed(notices: Map<String, Notice>): Boolean =
    notices["permissions"]?.input != true

/** A click belongs to the surface and target that rendered it. Used on the UI thread. */
internal class ShortcutReadiness(
    private val current: () -> Boolean,
    private val cleanup: () -> Unit = {},
) {
    private var closed = false

    fun run(action: () -> Unit): Boolean {
        if (closed || !current()) return false
        action()
        return true
    }

    fun close() {
        if (closed) return
        closed = true
        cleanup()
    }
}

internal fun shortcutCodes(codes: List<String>, held: Collection<String>): List<String> {
    if (codes.any { it in held && it !in MODIFIER_CODES }) return emptyList()
    return codes.distinct().filterNot { it in held }
}
