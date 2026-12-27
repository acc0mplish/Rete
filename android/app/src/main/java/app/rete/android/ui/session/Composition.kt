package app.rete.android.ui.session

internal val MODIFIER_CODES = setOf(
    "ShiftLeft", "ShiftRight", "ControlLeft", "ControlRight", "AltLeft", "AltRight", "MetaLeft", "MetaRight",
)

internal object Composition {
    inline fun withSelection(text: CharSequence, start: Int, end: Int, edit: () -> Boolean): Boolean =
        isBoundary(text, start) && isBoundary(text, end) && edit()

    class KeyRouter {
        private var acceptedEnter = false
        private var acceptedNumpadEnter = false

        fun forwardKey(
            code: String?,
            down: Boolean,
            text: CharSequence,
            enter: () -> Boolean,
            finishPending: () -> Unit,
            marked: Boolean = false,
            repeatCount: Int = 0,
            forward: () -> Boolean,
        ): Boolean {
            // enter() sends a complete press when needed, so consume its release too.
            if (code == "Enter") {
                if (!down) {
                    acceptedEnter = false
                    return true
                }
                if (repeatCount == 0) acceptedEnter = marked
                else if (acceptedEnter) return true
                return enter()
            }
            if (code == "NumpadEnter") {
                // Finishing clears the mark before repeats and the matching release arrive.
                if (down && repeatCount == 0) {
                    acceptedNumpadEnter = marked
                    if (marked) finishPending()
                }
                if (acceptedNumpadEnter) {
                    if (!down) acceptedNumpadEnter = false
                    return true
                }
            }
            if (down && code != null && code !in MODIFIER_CODES && text.isNotEmpty()) finishPending()
            return forward()
        }
    }

    inline fun setRegion(text: CharSequence, start: Int, end: Int, applyRegion: () -> Boolean): Boolean {
        // Android clips offsets, but clears the old mark before installing the new one.
        if (!isBoundary(text, start.coerceIn(0, text.length)) ||
            !isBoundary(text, end.coerceIn(0, text.length))) return false
        return applyRegion()
    }

    fun isBoundary(text: CharSequence, index: Int): Boolean =
        index in 0..text.length && (index == 0 || index == text.length ||
            !Character.isSurrogatePair(text[index - 1], text[index]))

    fun markedRange(text: CharSequence, start: Int, end: Int): IntRange? =
        if (start < end && isBoundary(text, start) && isBoundary(text, end)) start until end else null

    // The host can only append. Keep the editor intact while the IME can
    // insert more text before a pending suffix.
    fun commit(text: CharSequence, selectionStart: Int, selectionEnd: Int, clear: () -> Unit): String =
        if (selectionStart == text.length && selectionEnd == text.length) finish(text, clear) else ""

    fun finish(text: CharSequence, clear: () -> Unit): String {
        val pending = text.toString()
        clear()
        return pending
    }

    inline fun enter(text: CharSequence, mark: IntRange?, finishPending: () -> Unit, forward: () -> Unit) {
        if (text.isNotEmpty()) finishPending()
        if (mark == null) forward()
    }

    fun keyDeletionRange(text: CharSequence, start: Int, end: Int, forward: Boolean): IntRange? {
        if (!isBoundary(text, start) || !isBoundary(text, end)) return null
        if (start != end) return minOf(start, end) until maxOf(start, end)
        return when {
            forward && start < text.length -> start until Character.offsetByCodePoints(text, start, 1)
            !forward && start > 0 -> Character.offsetByCodePoints(text, start, -1) until start
            else -> null
        }
    }

    // IME deletion protects the entire interval spanning selection and composition.
    fun surroundingRanges(
        text: CharSequence,
        selectionStart: Int,
        selectionEnd: Int,
        before: Int,
        after: Int,
        codePoints: Boolean,
        composingStart: Int = -1,
        composingEnd: Int = -1,
    ): List<IntRange> {
        if (!isBoundary(text, selectionStart) || !isBoundary(text, selectionEnd)) return emptyList()
        var left = minOf(selectionStart, selectionEnd)
        var right = maxOf(selectionStart, selectionEnd)
        if (composingStart != -1 || composingEnd != -1) {
            if (!isBoundary(text, composingStart) || !isBoundary(text, composingEnd)) return emptyList()
            left = minOf(left, composingStart, composingEnd)
            right = maxOf(right, composingStart, composingEnd)
        }

        val start = if (codePoints) {
            Character.offsetByCodePoints(text, left, -before.coerceIn(0, Character.codePointCount(text, 0, left)))
        } else {
            val index = left - before.coerceIn(0, left)
            if (isBoundary(text, index)) index else index - 1
        }
        val stop = if (codePoints) {
            Character.offsetByCodePoints(text, right, after.coerceIn(0, Character.codePointCount(text, right, text.length)))
        } else {
            val index = right + after.coerceIn(0, text.length - right)
            if (isBoundary(text, index)) index else index + 1
        }

        // Delete right first to keep left offsets valid.
        // 왼쪽 위치가 바뀌지 않도록 오른쪽부터 삭제한다.
        return listOf(right until stop, start until left).filterNot { it.isEmpty() }
    }
}
